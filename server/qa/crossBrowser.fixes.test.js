import test from 'node:test';
import assert from 'node:assert/strict';
import { scaleScreenshots } from './browser.js';

const fakePage = width => { const calls = []; return { calls, viewportSize: () => ({ width, height: 800 }), screenshot: async options => { calls.push(options); return Buffer.alloc(1); } }; };

test('retina desktops and QHD screens are captured in CSS pixels; phones keep device pixels', async () => {
	const mac = scaleScreenshots(fakePage(1440), 2);
	await mac.screenshot({ type: 'jpeg' });
	assert.equal(mac.calls[0].scale, 'css');
	const phone = scaleScreenshots(fakePage(412), 2.625);
	await phone.screenshot({ type: 'jpeg' });
	assert.equal(phone.calls[0].scale, 'device');
	const plain = scaleScreenshots(fakePage(1440), 1);
	await plain.screenshot();
	assert.equal(plain.calls[0].scale, 'device');
});

test('a caller that asks for a scale gets it, and wrapping twice is harmless', async () => {
	const page = scaleScreenshots(scaleScreenshots(fakePage(1440), 2), 2);
	await page.screenshot({ scale: 'device' });
	assert.equal(page.calls.length, 1);
	assert.equal(page.calls[0].scale, 'device');
});

test('cancelled or blocked requests are not site failures in any engine', async () => {
	const { cancelledRequest } = await import('./browser.js');
	for (const text of ['net::ERR_ABORTED', 'net::ERR_BLOCKED_BY_CLIENT', 'NS_BINDING_ABORTED', 'NS_ERROR_ABORT', 'Load request cancelled', 'cancelled', 'Blocked by Content Security Policy']) assert.equal(cancelledRequest(text), true, text);
	for (const text of ['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CONNECTION_REFUSED', 'NS_ERROR_CONNECTION_REFUSED', 'Could not connect to the server.', 'The request timed out.']) assert.equal(cancelledRequest(text), false, text);
});

test('memory growth is not applicable outside Chrome-family browsers, so it is not a coverage gap', async () => {
	const { EXECUTORS } = await import('./executors.js');
	for (const engine of ['firefox', 'webkit']) {
		const result = await EXECUTORS.memory({ browser: { engine } }, { targets: ['https://example.test/'] });
		assert.equal(result.inconclusive, undefined);
		assert.match(result.notApplicable, /Chrome-family/);
	}
});

test('Safari on macOS tabs with Option+Tab so links are reachable; other browsers use Tab', async () => {
	const { tabKey } = await import('./executors.js');
	assert.equal(tabKey('webkit', 'darwin'), 'Alt+Tab');
	assert.equal(tabKey('webkit', 'linux'), 'Tab');
	assert.equal(tabKey('chromium', 'darwin'), 'Tab');
	assert.equal(tabKey('firefox', 'darwin'), 'Tab');
});
