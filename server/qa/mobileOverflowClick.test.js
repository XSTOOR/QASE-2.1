import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { revealInLayout } from './browser.js';

// A page wider than the phone (a common mobile defect) widens the layout viewport; Playwright's
// own scroll then pans only the visual viewport and presses land on the wrong element.
const PAGE = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<div style="position:relative;z-index:5;height:220px;background:#eee">Top panel</div>
<div style="width:900px;height:20px;background:#ccf">wide strip</div>
<div style="height:1100px"></div>
<button id=target onclick="this.textContent='pressed'">Press me</button><div style="height:1400px"></div>`;

test('a control below the fold on an overflowing phone page can be pressed', async () => {
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
		const page = await context.newPage();
		await page.setContent(PAGE);
		const target = page.locator('#target');
		const layoutWider = await page.evaluate(() => innerWidth - visualViewport.width);
		assert.ok(layoutWider > 100, 'the fixture really widens the layout viewport');
		assert.equal(await revealInLayout(target), true);
		await target.tap({ timeout: 4000 });
		assert.equal(await target.textContent(), 'pressed');
		await page.evaluate(() => window.scrollTo(0, 0));
		assert.equal(await revealInLayout(page.locator('div').first()), false, 'nothing to do for an element already on screen');
	} finally { await browser.close(); }
});
