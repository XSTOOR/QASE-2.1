import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser, VIEWPORTS } from '../browser.js';
import { boundaryInputs, caseTools, inspectCases } from './cases.js';

test('boundary checks respect numeric steps and custom formats', () => {
	const numeric = boundaryInputs({ type: 'number', min: '1', max: '6', step: '2' });
	assert.deepEqual(numeric.map(item => [item.value, item.valid]), [['-1', false], ['1', true], ['8', false]]);
	const email = boundaryInputs({ type: 'email', required: true, pattern: true, minLength: -1, maxLength: -1 });
	assert.deepEqual(email.map(item => item.name), ['empty', 'invalid format']);
});

test('skip sensitive fields and withhold optimistic cart passes when a write is needed', async t => {
	const writes = [];
	const server = http.createServer((req, res) => {
		if (req.method !== 'GET') writes.push(req.method);
		res.setHeader('Content-Type', 'text/html');
		res.end(`<form action="/checkout"><input required></form>
			<form><input required><input type="password"></form>
			<label>Card number<input required></label><input required value="existing"><input required type="email">
			<button type="button" onclick="document.querySelector('span').textContent='1';fetch('/add',{method:'POST'}).catch(()=>{})">Add to cart</button>
			<span data-cart-count>0</span>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	const browser = await createQaBrowser({ session: { targetUrl: url, engine: 'chromium' }, allowWrites: true,
		env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	await page.goto(url);
	const inventory = await page.evaluate(inspectCases);
	assert.deepEqual(inventory.fields.map(field => field.type), ['email']);
	const primary = { browser, profile: VIEWPORTS.desktop, label: 'Desktop' };
	const result = await caseTools.find(tool => tool.id === 'case_cart').run({ url, primary, deadline: Date.now() + 15000 });
	assert.deepEqual(writes, []);
	assert.equal(result.cases[0].state, 'inconclusive');
	assert.match(result.cases[0].actual, /request blocked/);
	assert.equal(result.candidates.length, 0);
	assert.equal(await page.locator('span').innerText(), '0');
});
