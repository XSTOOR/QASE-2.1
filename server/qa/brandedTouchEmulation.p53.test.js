import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateEnvironments } from '../environmentCatalog.js';
import { environmentEmulationOptions } from '../browserstackProvider.js';
import { createQaBrowser, primaryProfile, emulatedTouchDetected } from './browser.js';

/**
 * Phase 5.3 (#24905): branded Chromium binaries (seen: Opera 136) race applying
 * the context's touch emulation to new targets — a page can report
 * maxTouchPoints 0 and a fine pointer even though the context was created with
 * hasTouch, silently turning a tablet/phone run into a desktop run. openPage
 * re-asserts the emulation over CDP for branded binaries, so the run browser
 * really is the selected device.
 *
 * Requires the Opera binary on this machine and private-network access to the
 * probe server. Run with:
 *   QASE_RUN_BROWSER_TESTS=1 QASE_ALLOW_PRIVATE_NETWORK=true \
 *   QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 node --test server/qa/brandedTouchEmulation.p53.test.js
 */

const OPERA_PATH = '/workspace/.local-browsers/opera/usr/lib/x86_64-linux-gnu/opera-gx-stable/opera';
const hasOpera = await import('node:fs/promises').then(fs => fs.access(OPERA_PATH).then(() => true, () => false));

const newest = new Map();
for (const env of generateEnvironments()) {
	if (!env.active) continue;
	const key = `${env.platform}|${env.browserCode}|${env.deviceType}`;
	const current = newest.get(key);
	if (!current || Number.parseFloat(env.osVersion) >= Number.parseFloat(current.osVersion)) newest.set(key, env);
}

test('touch emulation survives page creation on a branded Chromium binary', { skip: !hasOpera || process.env.QASE_RUN_BROWSER_TESTS !== '1' }, async () => {
	const combo = newest.get('windows|opera|tablet');
	assert.ok(combo, 'a windows tablet Opera environment exists in the catalog');
	const emulation = environmentEmulationOptions(combo);
	assert.equal(emulation.hasTouch, true, 'the selected environment is a touch device');

	const probe = await httpServer();
	const ENV = { ...process.env, QASE_ALLOW_PRIVATE_NETWORK: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
	const session = { id: 'p53-branded-touch', targetUrl: probe.url, environmentSnapshot: combo, engine: 'chromium' };
	const browser = await createQaBrowser({ session, env: ENV });
	try {
		const facts = await browser.observeRuntime(primaryProfile(session));
		assert.equal(facts.brandedBinary?.fallbackUsed, false, 'the branded Opera binary really launched');
		// The matrix's engine-honest cross-engine touch check: pointer media
		// features on every engine, maxTouchPoints additionally on Chromium.
		assert.ok(emulatedTouchDetected(facts), `touch emulation lost: ${JSON.stringify({ mtp: facts.maxTouchPoints, coarse: facts.coarsePointer, any: facts.anyPointerCoarse })}`);
		// Repeated pages in one run: every target keeps the emulation.
		const profile = primaryProfile(session);
		for (let i = 0; i < 3; i++) {
			const { page } = await browser.openPage(profile);
			try {
				await page.goto(probe.url, { waitUntil: 'domcontentloaded' }).catch(() => {});
				const mtp = await page.evaluate(() => navigator.maxTouchPoints);
				const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
				assert.ok(mtp > 0 && coarse, `page ${i} lost touch emulation (mtp ${mtp}, coarse ${coarse})`);
			} finally { await page.close().catch(() => {}); }
		}
	} finally {
		await browser.close();
		await probe.close();
	}
});

test('desktop profiles are not given touch emulation they never asked for', { skip: !hasOpera || process.env.QASE_RUN_BROWSER_TESTS !== '1' }, async () => {
	const combo = newest.get('windows|opera|desktop');
	assert.ok(combo, 'a windows desktop Opera environment exists in the catalog');
	assert.equal(environmentEmulationOptions(combo).hasTouch, false, 'the desktop environment has no touch screen');

	const probe = await httpServer();
	const ENV = { ...process.env, QASE_ALLOW_PRIVATE_NETWORK: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
	const session = { id: 'p53-branded-desktop', targetUrl: probe.url, environmentSnapshot: combo, engine: 'chromium' };
	const browser = await createQaBrowser({ session, env: ENV });
	try {
		const facts = await browser.observeRuntime(primaryProfile(session));
		assert.equal(facts.brandedBinary?.fallbackUsed, false);
		assert.equal(emulatedTouchDetected(facts), false, `touch was wrongly emulated on a desktop profile: ${JSON.stringify({ mtp: facts.maxTouchPoints, coarse: facts.coarsePointer })}`);
	} finally {
		await browser.close();
		await probe.close();
	}
});

async function httpServer() {
	const server = http.createServer((req, res) => { res.writeHead(200); res.end('<!doctype html><html><body>ok</body></html>'); });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	server.url = `http://127.0.0.1:${server.address().port}/`;
	const rawClose = server.close.bind(server);
	server.close = () => new Promise(resolve => rawClose(() => resolve()));
	return server;
}
