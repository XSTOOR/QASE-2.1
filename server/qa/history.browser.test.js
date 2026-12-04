import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import http from 'node:http';
import { chromium, firefox, webkit } from 'playwright';
import { EXECUTORS } from './executors.js';

const fixture = http.createServer((req, res) => {
	if (req.url === '/') return res.writeHead(302, { location: '/chat/landing' }).end();
	res.writeHead(200, { 'content-type': 'text/html' }).end('<main>Chat</main>');
});
let base;
let browser;
before(async () => {
	browser = await chromium.launch();
	await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
	base = 'http://127.0.0.1:' + fixture.address().port;
});
after(async () => {
	await browser?.close();
	if (fixture.listening) await new Promise(resolve => fixture.close(resolve));
});

async function walk(targets, { brokenHash, instance = browser } = {}) {
	const context = await instance.newContext();
	try {
		return await EXECUTORS.history({
			profile: { name: 'desktop' }, deadline: Date.now() + 30_000,
			open: async url => {
				const page = await context.newPage();
				await page.goto(url);
				// A broken SPA router rewrites the hash when a history entry is restored.
				if (brokenHash) await page.evaluate(hash => {
					let returnedToStart = false;
					addEventListener('popstate', () => {
						if (location.hash === '#/one') returnedToStart = true;
						if (returnedToStart && location.hash === hash) history.replaceState(null, '', '#/wrong');
					});
				}, brokenHash);
				return { page, log: { pageErrors: [] } };
			},
			browser: { goto: (page, url) => page.goto(url), settle: page => page.evaluate(() => document.readyState) },
		}, { targets: targets.map(path => base + path) });
	} finally { await context.close(); }
}

test('history compares Back against the observed redirect destination', async () => {
	const result = await walk(['/', '/chat/selected']);
	assert.equal(result.tested, 1);
	assert.equal(result.candidates.length, 0);
	assert.ok(result.evidence.some(item => item.includes('Back: expected /chat/landing, reached /chat/landing')));
});

test('history still reports a real hash-route restoration defect', async () => {
	const result = await walk(['/chat#/one', '/chat#/two'], { brokenHash: '#/one' });
	assert.equal(result.candidates[0]?.detector, 'state.history_mismatch');
	assert.match(result.candidates[0].actual, /expected \/chat#\/one, reached \/chat#\/wrong/);
});

test('history records a gap when both targets land on one route', async () => {
	const result = await walk(['/', '/chat/landing']);
	assert.equal(result.tested, 0);
	assert.ok(result.inconclusive);
	assert.equal(result.candidates.length, 0);
});

for (const engine of [chromium, firefox, webkit]) {
	test(`${engine.name()} verifies the final Forward destination on a three-route journey`, async () => {
		const instance = engine === chromium ? browser : await engine.launch();
		try {
			const targets = ['/chat#/one', '/chat#/two', '/chat#/three'];
			const healthy = await walk(targets, { instance });
			assert.equal(healthy.tested, 1);
			assert.equal(healthy.candidates.length, 0);
			assert.deepEqual(healthy.evidence.filter(line => /^(Back|Forward):/.test(line)), [
				'Back: expected /chat#/two, reached /chat#/two.',
				'Back: expected /chat#/one, reached /chat#/one.',
				'Forward: expected /chat#/two, reached /chat#/two.',
				'Forward: expected /chat#/three, reached /chat#/three.',
			]);
			const broken = await walk(targets, { instance, brokenHash: '#/three' });
			assert.equal(broken.candidates.length, 1);
			assert.equal(broken.candidates[0].detector, 'state.history_mismatch');
			assert.equal(broken.candidates[0].actual, 'Forward: expected /chat#/three, reached /chat#/wrong.');
		} finally {
			if (instance !== browser) await instance.close();
		}
	});
}
