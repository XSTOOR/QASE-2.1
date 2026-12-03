import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { checkStuckLoaders, findClickBlockers, clickBlockerCandidates } from './animation.js';

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function page(html) {
	const p = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	await p.setContent(html);
	return p;
}
const ctx = { url: 'https://app.test/', viewport: 'desktop' };

test('a spinner that never goes away is a stuck loader; one that finishes is not', async () => {
	const stuck = await page('<main><div class="spinner" style="width:40px;height:40px;border:4px solid #333;border-radius:50%"></div><p>Dashboard</p></main>');
	const found = await checkStuckLoaders(stuck, { ...ctx, waitMs: 600 });
	assert.equal(found.length, 1);
	assert.equal(found[0].detector, 'motion.stuck_loader');
	assert.match(found[0].actual, /div\.spinner/);
	await stuck.close();

	const finishes = await page('<main><div class="loading" id="l" style="width:40px;height:40px;background:#333"></div></main><script>setTimeout(() => document.getElementById("l").remove(), 300)</script>');
	const quick = Date.now();
	assert.equal((await checkStuckLoaders(finishes, { ...ctx, waitMs: 6000 })).length, 0);
	assert.ok(Date.now() - quick < 2000, 'a loader that finishes ends the wait early');
	await finishes.close();

	const none = await page('<main><button>Save</button></main>');
	const started = Date.now();
	assert.equal((await checkStuckLoaders(none, { ...ctx, waitMs: 5000 })).length, 0);
	assert.ok(Date.now() - started < 1500, 'a page without loaders does not wait');
	await none.close();
});

test('an invisible backdrop over the page blocks clicks; a visible dialog or no overlay does not count', async () => {
	const blocked = await page('<button>Buy now</button><a href="/pricing">Pricing</a><div class="menu-backdrop" style="position:fixed;inset:0;opacity:0"></div>');
	const blockers = await findClickBlockers(blocked);
	assert.equal(blockers.length, 1);
	assert.equal(blockers[0].blocker, 'div.menu-backdrop');
	assert.deepEqual(blockers[0].blocked.sort(), ['Buy now', 'Pricing']);
	const [finding] = clickBlockerCandidates(blockers, { ...ctx, after: 'Menu' });
	assert.equal(finding.detector, 'motion.invisible_click_blocker');
	assert.equal(finding.title, 'After closing "Menu", an invisible layer blocks clicks');
	assert.equal(clickBlockerCandidates(blockers, { ...ctx, baseline: blockers }).length, 0, 'a blocker already there before opening is not blamed on the menu');
	await blocked.close();

	const visible = await page('<button>Buy now</button><div role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,.5)">Sign up</div>');
	assert.equal((await findClickBlockers(visible)).length, 0);
	await visible.close();

	const passThrough = await page('<button>Buy now</button><div style="position:fixed;inset:0;opacity:0;pointer-events:none"></div>');
	assert.equal((await findClickBlockers(passThrough)).length, 0);
	await passThrough.close();
});
