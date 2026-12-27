import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readLink } from '../linkRequests.js';
import { createPlayerLinkReader } from './linkReader.js';
import { TOOLS } from './tools.js';

const origin = 'https://fixture.test';
const about = origin + '/about';
const missing = origin + '/missing';
const timeout = () => Object.assign(new Error('Read timed out'), { name: 'TimeoutError' });
const html = text => new Response(`<title>${text}</title><h1>${text}</h1>`, { headers: { 'Content-Type': 'text/html' } });

test('navigation retries a timed-out shared destination and still verifies each distinct label', async () => {
	const requests = [];
	const fetchImpl = async url => {
		requests.push(url);
		if (requests.length === 1) throw timeout();
		return html('About');
	};
	const reader = createPlayerLinkReader(fetchImpl);
	const seen = new Set();
	const questions = [];
	const check = label => TOOLS.navigation.run({
		url: origin, obs: { url: origin, internal: [{ url: about, label, region: 'nav' }] }, fetchImpl, checkedNav: seen,
		deadline: Date.now() + 5000, linkReader: reader,
		models: { jevAvailable: () => true, decide: async (_state, body) => {
			questions.push(body.nav_0.instructions);
			return { nav_0: { noul: 0.99 } };
		} }
	});
	const results = await Promise.all([check('About'), check('About our team')]);
	assert.equal(requests.length, 2);
	assert.equal(questions.length, 2);
	assert.ok(results.every(result => !result.inconclusive && result.tested === 1));
	assert.deepEqual([...seen].sort(), [`About our team|${about}`, `About|${about}`].sort());

	const site = await TOOLS.links.run({
		origin, deadline: Date.now() + 5000, linkReader: reader,
		allLinks: new Map([[about, { text: 'About', pages: [origin] }], [missing, { text: 'Missing', pages: [origin] }]]),
		fetchImpl: async (url, options) => {
			assert.equal(options.method, 'HEAD');
			assert.equal(url, missing);
			requests.push(url);
			return new Response(null, { status: 404 });
		}
	});
	assert.deepEqual(requests, [about, about, missing]);
	assert.equal(site.tested, 2);
	assert.equal(site.verified, 1);
	assert.equal(site.inconclusive, undefined);
	assert.equal(site.candidates[0].data.link.status, 404);
});

test('an unresolved destination earns no checked label and stays visible beside a verified failure', async () => {
	let calls = 0;
	const fetchImpl = async url => {
		if (url === missing) return new Response(null, { status: 404 });
		calls++;
		throw timeout();
	};
	const seen = new Set();
	const result = await TOOLS.navigation.run({
		url: origin, obs: { url: origin, internal: [{ url: about, label: 'About', region: 'nav' }] }, fetchImpl,
		models: {}, checkedNav: seen, deadline: Date.now() + 5000
	});
	assert.equal(calls, 2);
	assert.equal(seen.size, 0);
	assert.match(result.inconclusive, /no verifiable response|did not return/);
	const site = await TOOLS.links.run({
		origin, deadline: Date.now() + 5000, fetchImpl,
		allLinks: new Map([[about, { text: 'About', pages: [origin] }], [missing, { text: 'Missing', pages: [origin] }]])
	});
	assert.equal(calls, 4);
	assert.equal(site.candidates.length, 1);
	assert.match(site.inconclusive, /no verified response/);
});

test('after two attempts a shared timeout still produces a gap and sends no more GETs in that run', async () => {
	let calls = 0;
	const reader = createPlayerLinkReader(async () => { calls++; throw timeout(); });
	const first = await reader.read(about, Date.now() + 5000);
	const second = await reader.read(about, Date.now() + 5000);
	assert.equal(calls, 2);
	assert.equal(first.attempts, 2);
	assert.equal(second.status, undefined);
	assert.ok(second.error);
	assert.equal(reader.successful(about), undefined);
});

test('site link evidence records a timed-out HEAD recovered by GET and identifies access refusals', async () => {
	const blocked = origin + '/private';
	const calls = [];
	const result = await TOOLS.links.run({ origin, deadline: Date.now() + 5000,
		allLinks: new Map([[about, { text: 'About', pages: [origin] }], [blocked, { text: 'Private', pages: [origin] }]]),
		fetchImpl: async (url, options) => {
			calls.push([url, options.method]);
			if (url === blocked) return new Response(null, { status: 403 });
			if (options.method === 'HEAD') throw timeout();
			return new Response(null, { status: 200 });
		} });
	assert.ok(calls.some(([url, method]) => url === about && method === 'GET'));
	assert.deepEqual(result.records.map(({ url, outcome, status }) => [url, outcome, status]), [[about, 'Verified', 200], [blocked, 'Blocked', 403]]);
	assert.equal(result.verified, 1);
	assert.match(result.inconclusive, /1 of 2/);
	assert.equal(result.candidates.length, 0);
});

test('the deadline cancels slow reads and prevents a retry after budget expires', async () => {
	let requests = 0;
	const result = await readLink({
		deadline: Date.now() + 40, timeoutMs: 10_000, retry: true, run: async signal => {
			requests++;
			await delay(2500, undefined, { signal });
			return { status: 200 };
		}
	});
	assert.equal(requests, 1);
	assert.equal(result.attempts, 1);
	assert.ok(result.error);
});

test('a successful shell response cannot verify a client-side destination', async () => {
	const url = origin + '/#/offers?private=hidden';
	const fetchImpl = () => { throw new Error('client routes do not make HTTP requests'); };
	const menu = await TOOLS.navigation.run({ url: origin, obs: { internal: [{ url, label: 'Offers', region: 'nav' }] }, checkedNav: new Set(), fetchImpl });
	assert.equal(menu.tested, 0);
	assert.match(menu.inconclusive, /client-side/);
	const site = await TOOLS.links.run({ origin, allLinks: new Map([[url, { pages: [origin] }]]), fetchImpl, deadline: Date.now() + 1000 });
	assert.equal(site.verified, 0);
	assert.equal(site.records[0].url, origin + '/#/offers');
	assert.equal(site.records[0].outcome, 'Unverified');
});
