import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { rememberInteractionStart } from './interactionStart.js';
import { TOOLS } from './tools.js';

test('unchanged public tabs save a document load per view and keep every interaction', { timeout: 100_000 }, async t => {
	const requests = [];
	const controls = ['Show shipping', 'Show returns'];
	const fixture = createServer((request, response) => {
		const url = new URL(request.url, 'http://fixture');
		if (url.pathname !== '/') return response.writeHead(404).end();
		requests.push(url.searchParams.get('view'));
		response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
		response.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
			<title>Order details</title><main><h1>Order details</h1>
			${controls.map((label, i) => `<details><summary id="control-${i}">${label}</summary><p>Policy ${i}</p></details>`).join('')}
			<div style="height:1400px"></div></main></html>`);
	});
	await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { fixture.close(resolve); fixture.closeAllConnections(); }));
	const url = `http://127.0.0.1:${fixture.address().port}/`;
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const run = async (reuse, changed = false) => {
		const before = requests.length;
		const clicks = [];
		const views = [];
		const starts = new Map();
		try {
			for (const [name, viewport] of Object.entries({ desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } })) {
				const page = await instance.newPage({ viewport, hasTouch: name === 'mobile' });
				const browser = {
					engine: 'chromium',
					goto: (tab, target) => tab.goto(target),
					interact: fn => fn(),
					activate: async locator => { clicks.push(name + ' ' + await locator.innerText()); await locator.click(); }
				};
				const view = { key: name, name, label: name, page, profile: { hasTouch: name === 'mobile' }, browser, log: {} };
				views.push(view);
				await page.goto(url);
				if (reuse) starts.set(name, await rememberInteractionStart(page));
				await page.evaluate(() => scrollTo(0, 600));
				if (changed) await page.locator('details').first().evaluate(el => { el.open = true; });
			}
			const result = await TOOLS.interactions.run({ url, views, seenControls: {}, deadline: Date.now() + 30_000,
				save: async () => 'fixture-artifact', publicReadOnly: true, interactionStarts: starts });
			return { loads: requests.length - before, clicks: clicks.sort(), tested: result.tested,
				candidates: result.candidates.map(item => item.detector).sort(), inconclusive: result.inconclusive,
				reused: result.evidence.filter(line => line.includes('reused the unchanged document')).length };
		} finally {
			await Promise.allSettled([...starts.values()].map(snapshot => snapshot?.dispose()));
			await Promise.allSettled(views.map(view => view.page.close()));
		}
	};
	const baseline = await run(false);
	const optimized = await run(true);
	const changed = await run(true, true);
	assert.equal(baseline.tested, 4);
	assert.deepEqual(optimized.clicks, baseline.clicks);
	assert.equal(optimized.tested, baseline.tested);
	assert.deepEqual(optimized.candidates, baseline.candidates);
	assert.equal(optimized.inconclusive, baseline.inconclusive);
	assert.equal(optimized.loads, baseline.loads - 2);
	assert.equal(optimized.reused, 2);
	assert.equal(changed.reused, 0);
	assert.equal(changed.loads, baseline.loads);
	assert.deepEqual(changed.clicks, baseline.clicks);
	t.diagnostic(JSON.stringify({ baseline, optimized, changed }));
});
