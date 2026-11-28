'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { fixtures } from './fixtures.js';
import { evaluateNativeValidation, findFieldMessage, validateFormFieldResult } from './forms.js';
import { validValueFor, invalidValueFor } from './testdata.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

let fixture;
let browser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(fixtures.form);
	});
	fixture = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '') + ',127.0.0.1';
	browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
});

test.after(async () => {
	if (browser) await browser.close();
	if (fixture) await new Promise(r => fixture.server.close(r));
});

it('valid email accepted; invalid email rejected with a NATIVE message', async () => {
	const page = await browser.newPage();
	try {
		await page.goto(fixture.base, { waitUntil: 'load' });
		const field = { inputType: 'email', attributes: {} };
		await page.fill('#email', validValueFor(field));
		const native = await evaluateNativeValidation(page, '#email');
		assert.equal(native.valid, true, 'synthetic valid email passes native validation');

		await page.fill('#email', invalidValueFor(field));
		const invalid = await evaluateNativeValidation(page, '#email');
		assert.equal(invalid.valid, false);
		assert.ok(invalid.failedConstraints.includes('typeMismatch'));
		const message = await findFieldMessage(page, '#email');
		assert.ok(message.native, 'browser-native message present');
		const verdict = validateFormFieldResult({ expected: 'invalid + message', native: invalid, message, associated: message.associated });
		assert.equal(verdict.status, 'passed');
		assert.equal(verdict.messageSource, 'browser-native');
	} finally { await page.close(); }
});

it('custom JS validation message is detected as custom-js, not conflated with native', async () => {
	const page = await browser.newPage();
	try {
		await page.goto(fixture.base, { waitUntil: 'load' });
		// The custom-validated field rejects non-QA codes via JS + aria-describedby,
		// with NO native constraint (type=text, no pattern): pure custom validation.
		await page.fill('#custom-code', 'ZZ-nope');
		await page.click('#submit-btn');
		const message = await findFieldMessage(page, '#custom-code');
		assert.ok(message.custom, 'custom message found');
		assert.equal(message.associated, true, 'message associated via aria-describedby');
		const native = await evaluateNativeValidation(page, '#custom-code');
		assert.equal(native.valid, true, 'native sees no violation — only the custom validator rejects');
		const verdict = validateFormFieldResult({ expected: 'invalid + message', native: { exists: true, valid: false, failedConstraints: ['custom'] }, message, associated: true });
		assert.equal(verdict.status, 'passed');
		assert.equal(verdict.messageSource, 'custom-js');
	} finally { await page.close(); }
});

it('empty required fields are invalid; invalid forms are blocked from submission', async () => {
	const page = await browser.newPage();
	try {
		await page.goto(fixture.base, { waitUntil: 'load' });
		// Submit empty form through real click — the browser blocks it (no
		// console 'submitted' marker, form invalid).
		await page.click('#submit-btn');
		const submitted = await page.evaluate(() => window.__qaseFormSubmitted === true);
		assert.equal(submitted, false, 'invalid form NOT submitted');
		const native = await evaluateNativeValidation(page, '#email');
		assert.equal(native.valid, false);
		assert.ok(native.failedConstraints.includes('valueMissing'));
	} finally { await page.close(); }
});

it('a fully valid synthetic form CAN submit — but the engine leaves that gated by authorization', async () => {
	const page = await browser.newPage();
	try {
		await page.goto(fixture.base, { waitUntil: 'load' });
		await page.fill('#email', validValueFor({ inputType: 'email' }));
		await page.fill('#custom-pw', 'LongEnough1!');
		await page.selectOption('#country', 'fr');
		// Listen for the submit marker before triggering it, so the navigation
		// (default GET to the same URL) can't destroy the read.
		const submittedPromise = page.waitForFunction(() => window.__qaseFormSubmitted === true, { timeout: 5000 }).then(() => true).catch(() => false);
		await page.evaluate(() => {
			const form = document.getElementById('signup');
			if (form.requestSubmit) form.requestSubmit(); else form.submit();
		});
		assert.equal(await submittedPromise, true, 'valid form submits when native validation passes');
	} finally { await page.close(); }
});
