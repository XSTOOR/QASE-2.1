import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { throttle } from './executors.js';

test('outside Chromium a slow connection is simulated by holding each request', async t => {
	const server = http.createServer((request, response) => {
		if (request.url === '/') response.end('<html><body><img src="/a.png"><script src="/b.js"></script>ok</body></html>');
		else response.end('');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const browser = await chromium.launch();
	t.after(async () => { await browser.close(); server.close(); });
	const url = `http://127.0.0.1:${server.address().port}/`;
	const page = await browser.newPage();
	assert.equal(await throttle(page, 'firefox', { latency: 300 }), 'route');
	const started = Date.now();
	await page.goto(url, { waitUntil: 'load' });
	assert.ok(Date.now() - started >= 550, 'the page and its subresources were each held');
	assert.equal(await page.textContent('body'), 'ok');
	const fast = await browser.newPage();
	assert.equal(await throttle(fast, 'chromium'), 'network');
});
