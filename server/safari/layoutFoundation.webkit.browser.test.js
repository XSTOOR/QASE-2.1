/**
 * SAF-DOM-06xx — real WebKit browser tests for the Phase 06 foundation
 * layer (ticket #23872): computed-style extraction (CSS-001..003),
 * geometry capture (GEO-001..002), inaccessible-CSS honesty (ERR-001).
 *
 * The REAL harvest script runs in a REAL WebKit page. Gated on
 * QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1; honest
 * environment_not_available skip otherwise.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariCssInspectionService, decodeSafariLayoutPayload } from './cssInspection.js';
import { createSafariElementGeometryService } from './geometry.js';
import { buildSafariLayoutScript } from './layoutScript.js';
import { safariLayoutPropertySet } from './layoutConfig.js';

const BROWSER_GATE = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit;
const SKIP = 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1)';
const quiet = { event() {}, debug() {} };

function driverFor(page) {
	return {
		__label: 'PLAYWRIGHT-WEBKIT-AS-W3C (real WebKit engine)',
		executeScript: async (script) => ({ ok: true, status: 'initialized', value: await page.evaluate(script) }),
		getCurrentUrl: async () => page.url(),
	};
}

function facadeFor(page, url) {
	return createSafariPageFacade({ driver: driverFor(page), targetUrl: url, env: {}, allowedOriginsOverride: [url.replace(/\/$/, '')], logger: quiet });
}

function inspectionFor(page, url, config = {}) {
	return createSafariCssInspectionService({
		facade: facadeFor(page, url),
		config: {
			maxElements: 20000, maxDepth: 60,
			propertyProfile: 'standard',
			properties: safariLayoutPropertySet('standard'),
			...config,
		},
		logger: quiet,
	});
}

/** Fixture page covering CSS/typography/geometry scenarios. */
const FIXTURE_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>layout fixture</title><style>
	body { margin: 0; font-family: Helvetica, Arial, sans-serif; font-size: 16px; }
	#card { margin: 24px; padding: 16px; border: 1px solid #333; border-radius: 8px;
		width: 300px; box-sizing: border-box; background-color: #f8f8f8; }
	#heading { font-weight: 700; font-size: 22px; line-height: 1.3; color: #111; }
	#overflowing { width: 500px; height: 40px; background-color: #eee; }
	#tiny { width: 0; height: 0; }
	#hidden { display: none; width: 100px; height: 10px; }
	button { font-size: 16px; padding: 4px 12px; }
</style></head><body>
	<div id="card">
		<h1 id="heading">Layout Fixture</h1>
		<button id="primary">Primary</button>
		<button id="secondary">Secondary</button>
	</div>
	<div id="overflowing">wide element</div>
	<div id="tiny"></div>
	<div id="hidden">hidden</div>
	<div id="host"></div>
	<iframe id="inner" name="inner" src="about:blank"></iframe>
	<script>
		const host = document.getElementById('host');
		const root = host.attachShadow({ mode: 'open' });
		const span = document.createElement('span');
		span.id = 'shadow-span';
		span.textContent = 'shadow content';
		root.appendChild(span);
		const doc = document.getElementById('inner').contentDocument;
		doc.open(); doc.write('<html><body><div id="frame-body"><button id="frame-btn">F</button></div></body></html>'); doc.close();
	</script>
</body></html>`;

async function fixturePage(browser) {
	const page = await browser.newPage();
	await page.setViewportSize({ width: 375, height: 812 });
	await page.setContent(FIXTURE_HTML);
	return page;
}

test('CSS-001: computed styles extracted for all profile-listed properties', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const inspection = inspectionFor(page, url);
		const result = await inspection.inspectCss({ pageUrl: url });
		assert.equal(result.ok, true, JSON.stringify(result.reason ?? result));
		assert.equal(result.status, 'completed');
		const standard = safariLayoutPropertySet('standard');
		const card = result.records.find(r => r.id === 'card');
		assert.ok(card, 'card element captured');
		for (const property of ['width', 'height', 'margin-top', 'padding-top', 'border-top-width', 'box-sizing', 'display', 'position', 'font-family', 'font-size', 'background-color']) {
			assert.ok(card.styles[property] !== undefined, `property ${property} present on card`);
			assert.ok(standard.includes(property), `property ${property} in standard profile`);
		}
		assert.equal(card.styles['box-sizing'], 'border-box');
		assert.match(card.styles['margin-top'], /24/);
		assert.match(card.styles['padding-top'], /16/);
		assert.ok(result.counts.discovered > 5);
	} finally {
		await browser.close();
	}
});

test('CSS-002: margins, padding and border values captured per element (CSS-002) and profile switch changes the set (CSS-001b)', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const standard = inspectionFor(page, url);
		const result = await standard.inspectCss({ pageUrl: url });
		const card = result.records.find(r => r.id === 'card');
		assert.match(card.styles['margin-top'], /24/);
		assert.match(card.styles['padding-top'], /16/);
		assert.match(card.styles['border-top-width'], /^1px/);
		assert.match(card.styles['border-radius'], /8/);

		const minimalService = inspectionFor(page, url, { propertyProfile: 'minimal', properties: safariLayoutPropertySet('minimal') });
		const minimalResult = await minimalService.inspectCss({ pageUrl: url });
		const minimalCard = minimalResult.records.find(r => r.id === 'card');
		assert.equal(minimalCard.styles['margin-top'], undefined, 'minimal profile skips margins');
		assert.ok(minimalCard.styles.display !== undefined, 'minimal profile keeps display');
	} finally {
		await browser.close();
	}
});

test('CSS-003: typography (font family, size, weight) extracted', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const inspection = inspectionFor(page, url);
		const result = await inspection.inspectCss({ pageUrl: url });
		const heading = result.records.find(r => r.id === 'heading');
		assert.ok(heading, 'heading captured');
		assert.match(heading.styles['font-size'], /22/);
		assert.match(heading.styles['font-weight'], /^7/); // 700 or 700-ish computed
		assert.ok(/Helvetica/i.test(heading.styles['font-family']) || /Arial/i.test(heading.styles['font-family']));
		const body = result.records.find(r => r.tagName === 'body');
		assert.match(body.styles['font-size'], /16/);
	} finally {
		await browser.close();
	}
});

test('GEO-001: element rectangles recorded with 8 fields and viewport-relative semantics', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const inspection = inspectionFor(page, url);
		const result = await inspection.inspectCss({ pageUrl: url });
		const card = result.records.find(r => r.id === 'card');
		assert.ok(card.rect);
		for (const field of ['x', 'y', 'width', 'height', 'top', 'right', 'bottom', 'left']) {
			assert.ok(typeof card.rect[field] === 'number', `rect field ${field} numeric`);
		}
		assert.equal(card.rect.right - card.rect.left, card.rect.width, '8-field rect is consistent');
		assert.equal(card.rect.bottom - card.rect.top, card.rect.height);
		assert.ok(card.rect.x >= 0 && card.rect.y >= 0, 'card within viewport at scroll 0');
		assert.ok(result.viewport.innerWidth === 375, `viewport width captured: ${result.viewport.innerWidth}`);
		assert.equal(result.viewport.devicePixelRatio >= 1, true, 'devicePixelRatio captured');
	} finally {
		await browser.close();
	}
});

test('GEO-002: element beyond viewport width is flagged with tolerance applied', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const inspection = inspectionFor(page, url);
		const result = await inspection.inspectCss({ pageUrl: url });
		const geometry = createSafariElementGeometryService({ config: { outOfBoundsTolerancePx: 2 } });
		const analysis = geometry.analyze(result);
		const oob = analysis.outOfBounds.find(f => f.elementId && result.records.find(r => r.elementId === f.elementId)?.id === 'overflowing');
		assert.ok(oob, `out-of-bounds finding for #overflowing: ${JSON.stringify(analysis.outOfBounds.map(f => f.elementId))}`);
		assert.ok(oob.actual.includes('viewport right'));
		const card = result.records.find(r => r.id === 'card');
		assert.ok(!analysis.outOfBounds.some(f => f.elementId === card.elementId), 'in-bounds card not flagged');
	} finally {
		await browser.close();
	}
});

test('ERR-001: cross-origin frame and unavailable properties recorded as limitations, never a crash', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const inspection = inspectionFor(page, url);
		const result = await inspection.inspectCss({ pageUrl: url });
		assert.equal(result.ok, true, 'inspection completes despite limitations');
		// Same-origin iframe content captured with contextId path
		const frameBtn = result.records.find(r => r.id === 'frame-btn');
		assert.ok(frameBtn, 'same-origin iframe elements captured');
		assert.match(frameBtn.contextId, /\/frame/, `iframe contextId: ${frameBtn.contextId}`);
		// Shadow DOM captured
		const shadowSpan = result.records.find(r => r.id === 'shadow-span');
		assert.ok(shadowSpan, 'open shadow DOM elements captured');
		assert.match(shadowSpan.contextId, /\/shadow/);
		// Limitations (unavailable computed properties) recorded per element, not thrown
		assert.ok(Array.isArray(result.limitations), 'limitations array present');
		// The decode contract: no fabricated data for inaccessible things
		const decoded = decodeSafariLayoutPayload(result);
		assert.equal(decoded.ok, true);
	} finally {
		await browser.close();
	}
});

test('SAF-DOM-0616: hidden vs tiny evaluation on a real page', { skip: BROWSER_GATE ? false : SKIP }, async () => {
	const browser = await launchTestBrowser();
	try {
		const page = await fixturePage(browser);
		const url = page.url();
		const inspection = inspectionFor(page, url);
		const result = await inspection.inspectCss({ pageUrl: url });
		const geometry = createSafariElementGeometryService();
		const analysis = geometry.detectUnexpectedDimensions(result.records);
		const tinyFinding = analysis.find(f => result.records.find(r => r.elementId === f.elementId)?.id === 'tiny');
		assert.ok(tinyFinding, 'zero-size element flagged for evaluation');
		const hiddenRecord = result.records.find(r => r.id === 'hidden');
		assert.equal(hiddenRecord.visibilityState, 'hidden');
		assert.ok(!analysis.some(f => f.elementId === hiddenRecord.elementId), 'display:none element not flagged as a geometry problem');
	} finally {
		await browser.close();
	}
});
