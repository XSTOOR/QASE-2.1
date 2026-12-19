import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createSqaTestServer } from '../../../scripts/sqa-test-runtime.mjs';
import { observePage } from './observe.js';
import { createReplayStore, settingsKey } from './replay.js';

test('a new player run reads a changed heading from the page with replay off', { timeout: 180_000 }, async t => {
	const directory = await mkdtemp(path.join(tmpdir(), 'qase-player-fresh-heading-'));
	let heading = 'Order successful';
	const visits = [];
	const fixture = createServer((request, response) => {
		if (request.url !== '/') {
			response.writeHead(404).end();
			return;
		}
		visits.push(heading);
		response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
		response.end(`<!doctype html><html lang="en"><title>Order receipt</title><main><h1>${heading}</h1></main></html>`);
	});
	await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => {
		fixture.close(resolve);
		fixture.closeAllConnections();
	}));
	const targetUrl = `http://127.0.0.1:${fixture.address().port}/`;
	const { host, origin } = new URL(targetUrl);
	const replayDir = path.join(directory, 'replay');
	const runtime = await createSqaTestServer(directory, { env: {
		QASE_QA_ENGINE: 'player', QASE_REPLAY: 'false', QASE_REPLAY_DIR: replayDir,
		QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '1', QASE_PLAYER_JOURNEYS: '0'
	} });
	t.after(() => runtime.stop());
	await runtime.start();

	async function request(route, body) {
		const response = await fetch(runtime.base + route, body === undefined ? {} : {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: runtime.base },
			body: JSON.stringify(body)
		});
		assert.ok(response.ok, `${route} returned ${response.status}: ${response.ok ? '' : await response.text()}`);
		return response.json();
	}

	async function run(expectedHeading) {
		const before = visits.length;
		const created = await request('/api/sessions', {
			targetUrl, engine: 'chromium', qaViews: [{ engine: 'chromium', size: 'desktop' }]
		});
		const route = `/api/sessions/${created.id}`;
		await request(route + '/message', { text: `Test the page at ${targetUrl}` });
		let result;
		const deadline = Date.now() + 70_000;
		do {
			await delay(300);
			result = await request(route);
		} while (Date.now() < deadline && !['done', 'error', 'interrupted', 'awaiting_input'].includes(result.status));
		assert.equal(result.status, 'done', JSON.stringify({ id: created.id, phases: result.hybrid?.phases }));
		assert.equal(result.report.engine.architecture, 'player');
		assert.equal(result.report.engine.replayEnabled, false);
		assert.equal(result.report.engine.replayed, 0);
		assert.equal(result.report.engine.views.length, 1);
		assert.equal(result.report.engine.views[0].engine, 'chromium');
		const page = result.hybrid.plan.scenarios.find(check => check.unit === 'page' && check.page === targetUrl);
		assert.ok(page?.evidence.includes(`Observed heading: ${expectedHeading}`), JSON.stringify(page));
		assert.ok(page.evidence.some(line => line.startsWith('Checks run: ') && line.includes('Layout, accessibility')));
		assert.ok(visits.slice(before).includes(expectedHeading), 'the fixture received a new browser visit');
		return { id: created.id, view: result.report.engine.views[0], evidence: page.evidence };
	}

	const first = await run(heading);
	const browser = await chromium.launch();
	let fingerprint;
	try {
		const page = await browser.newPage();
		await page.goto(targetUrl);
		fingerprint = (await observePage(page, { origin, inScope: url => new URL(url).origin === origin })).fingerprint;
	} finally { await browser.close(); }
	const settings = settingsKey({ views: [first.view] });
	const oldResult = { fingerprint, settings, tools: ['page_audit'], candidates: [], links: [] };
	const enabledStore = createReplayStore({ dir: replayDir, enabled: true });
	await enabledStore.remember(host, targetUrl, oldResult);
	await enabledStore.save(host);
	const cacheFile = path.join(replayDir, `${host.replace(/[^a-z0-9.-]/g, '_')}.json`);
	const cacheBefore = await readFile(cacheFile);
	assert.ok(await enabledStore.lookup(host, targetUrl, { fingerprint, settings }));

	heading = 'Payment failed';
	const second = await run(heading);
	assert.notEqual(first.id, second.id);
	assert.deepEqual(await readFile(cacheFile), cacheBefore, 'the disabled player should leave the saved cache untouched');
	console.log(JSON.stringify({ first, second, replayedPages: [0, 0] }));
});
