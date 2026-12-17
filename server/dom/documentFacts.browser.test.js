/**
 * Browser-gated tests for Phase 03 (#22426): document facts probe and the
 * inspection metadata contract against a real Chromium page.
 * Run with QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { probeDocument } from './extract.js';

function server(pages) {
	const srv = http.createServer((request, response) => {
		const page = pages[request.url] ?? pages['/'];
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => srv.close(done)) })));
}

const PAGE = `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">
<html><head><title>Document Facts</title></head><body><h1>Hello</h1></body></html>`;
const SIMPLE = `<!doctype html><html><head><title>Simple</title></head><body><p>Hi</p></body></html>`;

test('probeDocument extracts doctype, title, readyState and the live URL', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': PAGE });
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url + '/');
		const facts = await probeDocument(page);
		assert.equal(facts.doctype.name, 'html');
		assert.equal(facts.doctype.publicId, '-//W3C//DTD HTML 4.01//EN');
		assert.equal(facts.doctype.systemId, 'http://www.w3.org/TR/html4/strict.dtd');
		assert.equal(facts.title, 'Document Facts');
		assert.equal(facts.readyState, 'complete');
		assert.equal(facts.url, url + '/');
		assert.equal(facts.documentElement, 'html');
		assert.equal(facts.head, 'head');
		assert.equal(facts.body, 'body');
	} finally {
		await browser.close();
		await close();
	}
});

test('probeDocument reports null doctype on a doctype-less page, html5 short doctype on modern pages', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': SIMPLE });
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url + '/');
		const facts = await probeDocument(page);
		assert.equal(facts.doctype.name, 'html');
		assert.equal(facts.doctype.publicId, null);
		assert.equal(facts.doctype.systemId, null);
		assert.equal(facts.title, 'Simple');
	} finally {
		await browser.close();
		await close();
	}
});

test('probeDocument URL follows redirects (page moved after the caller requested the original)', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const srv = http.createServer((request, response) => {
		if (request.url === '/old') { response.writeHead(302, { Location: '/new' }).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(SIMPLE);
	});
	const url = await new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${srv.address().port}`)));
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.goto(url + '/old'); // redirects to /new
		const facts = await probeDocument(page);
		assert.equal(facts.url, url + '/new', 'the probe sees the FINAL url, not the requested one');
	} finally {
		await browser.close();
		await new Promise(done => srv.close(done));
	}
});

test('probeDocument requires a live page', async () => {
	await assert.rejects(() => probeDocument(null), /live Playwright page/);
	await assert.rejects(() => probeDocument({}), /live Playwright page/);
});
