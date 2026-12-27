import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createQaBrowser } from '../browser.js';
import { followObservedJourney, observedJourneys } from './observedJourneys.js';

test('observed journeys rebind the original region and verify a fresh click and destination', { timeout: 90000 }, async t => {
	const visits = [];
	const server = createServer((request, response) => {
		visits.push(request.url);
		const paths = {
			'/background/': '<header><a href="/solutions/" onclick="navigator.sendBeacon(\'/ping\', \'x\')">Solutions</a></header>',
			'/error-source/': '<header><a href="/error/">Solutions</a></header>',
			'/error/': '<h1>Fresh solution heading</h1>',
			'/': '<header><a href="/solutions/">Solutions</a></header><footer><a href="/elsewhere/">Solutions</a></footer>',
			'/duplicate/': '<header><a href="/solutions/">Solutions</a><a href="/solutions/">Solutions</a></header>',
			'/stale/': '<header><a href="/elsewhere/">Solutions</a></header><footer><a href="/solutions/">Solutions</a></footer>',
			'/solutions/': '<h1>Fresh solution heading</h1>',
			'/elsewhere/': '<h1>Wrong destination</h1>'
		};
		response.writeHead(request.url === '/error/' ? 503 : paths[request.url] ? 200 : 404, { 'Content-Type': 'text/html' });
		response.end('<!doctype html><title>Journey fixture</title><main>' + (paths[request.url] ?? '') + '</main>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
	const source = 'http://127.0.0.1:' + server.address().port + '/';
	const destination = source + 'solutions/';
	const expectedHeading = 'Fresh solution heading';
	const [journey] = observedJourneys({ source,
		links: [{ label: 'Solutions', url: destination, region: 'header', visible: true }],
		pages: [{ url: destination, status: 200, heading: expectedHeading }], limit: 1 });
	const browser = await createQaBrowser({
		session: { id: 'observed-journey-fixture', targetUrl: source, engine: 'chromium' }, allowWrites: false,
		env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' }
	});
	t.after(() => browser.close());
	const profile = { name: 'desktop', viewport: { width: 1440, height: 900 } };
	const run = (overrides = {}, save = async image => image.length && 'fresh-artifact') => followObservedJourney({
		browser, profile, journey: { ...journey, ...overrides }, deadline: Date.now() + 12000, stopped: () => false, save
	});

	const verified = await run();
	assert.equal(verified.outcome, 'passed', JSON.stringify(verified));
	assert.equal(verified.steps, 1);
	assert.equal(verified.artifactId, 'fresh-artifact');
	assert.match(verified.evidence.join(' '), /header.*Solutions/);
	assert.match(verified.evidence.join(' '), /Fresh solution heading/);
	assert.equal(visits.filter(url => url === '/solutions/').length, 1);
	assert.ok(!visits.includes('/elsewhere/'));

	for (const url of ['duplicate/', 'stale/']) {
		const before = visits.filter(path => path === '/solutions/').length;
		const result = await run({ source: source + url });
		assert.equal(result.outcome, 'inconclusive');
		assert.equal(result.steps, 0);
		assert.match(result.reason, /original header link/i);
		assert.equal(visits.filter(path => path === '/solutions/').length, before);
	}

	const beacon = await run({ source: source + 'background/' });
	assert.equal(beacon.outcome, 'passed', JSON.stringify(beacon));
	assert.ok(!visits.includes('/ping'));
	assert.match(beacon.evidence.join(' '), /Blocked background writes/);
	const errorPage = await run({ source: source + 'error-source/', destination: source + 'error/' });
	assert.equal(errorPage.outcome, 'inconclusive');
	assert.match(errorPage.reason, /503/);

	const unmatchedHeading = await run({ heading: 'Different expected heading' });
	assert.equal(unmatchedHeading.outcome, 'inconclusive');
	assert.equal(unmatchedHeading.steps, 1);
	assert.match(unmatchedHeading.reason, /expected heading/i);
	assert.match(unmatchedHeading.evidence.join(' '), /Fresh solution heading/);

	const noScreenshot = await run({}, async () => undefined);
	assert.equal(noScreenshot.outcome, 'inconclusive');
	assert.equal(noScreenshot.steps, 1);
	assert.match(noScreenshot.reason, /evidence image/i);
});
