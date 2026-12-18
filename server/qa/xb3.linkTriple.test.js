/**
 * Phase XB3 (#23155) — link destination triple (Gap 5).
 * checkLinks records (source page, href, actual final destination URL) on
 * broken-link findings; redirect chains surface the REAL landing URL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLinks } from './crawl.js';

function fakeFetch(responses) {
	return async (url, init = {}) => {
		const hit = responses[url] ?? responses['*'];
		if (!hit) throw Object.assign(new Error('not found'), { cause: { code: 'ENOTFOUND' } });
		return {
			status: hit.status ?? 200,
			url: hit.finalUrl ?? url,
			body: { cancel: async () => {} },
			// 405-style fallback never triggers (status 200/404 path).
		};
	};
}

test('broken internal link carries the structured destination triple (source, href, destination)', async () => {
	const fetchImpl = fakeFetch({
		'https://site.test/missing': { status: 404 },
		'*': { status: 200 }
	});
	const links = new Map([
		['https://site.test/missing', { text: 'Docs', pages: ['https://site.test/'] }]
	]);
	const { candidates } = await checkLinks({ links, origin: 'https://site.test', fetchImpl });
	assert.equal(candidates.length, 1);
	const link = candidates[0].data.link;
	assert.equal(link.source, 'https://site.test/');
	assert.equal(link.href, 'https://site.test/missing');
	assert.equal(link.destination, null, 'no redirect — destination null, href is the answer');
	assert.equal(link.status, 404);
	assert.match(candidates[0].actual, /HTTP 404/);
});

test('redirecting broken link records the ACTUAL final destination URL', async () => {
	const fetchImpl = fakeFetch({
		'https://site.test/old': { status: 404, finalUrl: 'https://site.test/moved-page' },
		'*': { status: 200 }
	});
	const links = new Map([
		['https://site.test/old', { text: 'Old page', pages: ['https://site.test/settings'] }]
	]);
	const { candidates } = await checkLinks({ links, origin: 'https://site.test', fetchImpl });
	assert.equal(candidates.length, 1);
	const link = candidates[0].data.link;
	assert.equal(link.destination, 'https://site.test/moved-page');
	assert.match(candidates[0].actual, /Resolved to https:\/\/site\.test\/moved-page after redirect\./);
});

test('healthy links produce no candidates', async () => {
	const fetchImpl = fakeFetch({ '*': { status: 200 } });
	const links = new Map([
		['https://site.test/about', { text: 'About', pages: ['https://site.test/'] }],
		['https://external.test/ok', { text: 'External', pages: ['https://site.test/'] }]
	]);
	const { candidates } = await checkLinks({ links, origin: 'https://site.test', fetchImpl });
	assert.equal(candidates.length, 0);
});

test('network-error internal link still records the triple with an error status', async () => {
	const fetchImpl = async () => { throw Object.assign(new Error('boom'), { cause: { code: 'ECONNREFUSED' } }); };
	const links = new Map([
		['https://site.test/down', { text: 'Contact', pages: ['https://site.test/contact'] }]
	]);
	const { candidates } = await checkLinks({ links, origin: 'https://site.test', fetchImpl });
	assert.equal(candidates.length, 1);
	const link = candidates[0].data.link;
	assert.equal(link.href, 'https://site.test/down');
	assert.equal(link.source, 'https://site.test/contact');
	assert.match(String(link.status), /ECONNREFUSED/);
});

test('external error does not create a finding (isInternal=false), external 500 does', async () => {
	const fetchImpl = fakeFetch({
		'https://external.test/dead': { status: 502 },
		'*': { status: 200 }
	});
	const links = new Map([
		['https://external.test/gone', { text: 'Gone', pages: ['https://site.test/'] }],
		['https://external.test/dead', { text: 'Dead', pages: ['https://site.test/'] }]
	]);
	const { candidates } = await checkLinks({ links, origin: 'https://site.test', fetchImpl });
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].data.link.href, 'https://external.test/dead');
	assert.equal(candidates[0].data.link.status, 502);
});

test('a slow link does not delay the next request and the six-request cap is retained', async () => {
	const urls = Array.from({ length: 13 }, (_, index) => 'https://site.test/' + index);
	const links = new Map(urls.map(url => [url, { pages: ['https://site.test/'] }]));
	let active = 0;
	let maximum = 0;
	const started = [];
	const slow = Promise.withResolvers();
	const seventh = Promise.withResolvers();
	const fetchImpl = async url => {
		started.push(url);
		maximum = Math.max(maximum, ++active);
		if (url === urls[0]) await slow.promise;
		else await new Promise(resolve => setImmediate(resolve));
		if (url === urls[6]) seventh.resolve();
		active--;
		return { status: 404, url };
	};
	const pending = checkLinks({ links, origin: 'https://site.test', fetchImpl });
	let timer;
	try {
		await Promise.race([seventh.promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error('A free request slot remained idle')), 1000);
		})]);
	} finally {
		clearTimeout(timer);
		slow.resolve();
	}
	const result = await pending;
	assert.equal(maximum, 6);
	assert.deepEqual(started, urls);
	assert.equal(result.checked, urls.length);
	assert.equal(result.remaining, 0);
	assert.deepEqual(result.candidates.map(item => item.data.link.href), urls);
});

test('an expired link deadline reports the unattempted requests', async () => {
	const links = new Map([['https://site.test/', { pages: ['https://site.test/'] }]]);
	const result = await checkLinks({
		links, origin: 'https://site.test', deadline: Date.now() - 1,
		fetchImpl: () => assert.fail('An expired check must not dispatch a request')
	});
	assert.equal(result.checked, 0);
	assert.equal(result.remaining, 1);
});
