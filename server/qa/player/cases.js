import { candidate } from '../findings.js';
import { boundedStep } from './journey.js';

// One inventory for discovery and execution. No field values leave the page.
export function inspectCases(mark = false) {
	if (mark) {
		for (const key of ['boundary', 'filter', 'result', 'add', 'badge', 'qty', 'price', 'total']) {
			const name = 'data-qase-' + key;
			document.querySelectorAll('[' + name + ']').forEach(el => el.removeAttribute(name));
		}
	}
	const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
	const usable = el => visible(el) && !el.matches(':disabled,[readonly],[aria-disabled=true]') && !el.value &&
		!el.closest('[role=dialog], [aria-modal=true]') &&
		!el.form?.querySelector('input[type=password],input[autocomplete*=one-time-code],input[autocomplete*="cc-"],input[autocomplete=username]') &&
		!/sign[-_ ]?in|log[-_ ]?in|checkout|payment|billing|register|sign[-_ ]?up/i.test([el.form?.id, el.form?.name, el.form?.getAttribute('action'), el.form?.getAttribute('aria-label')].join(' ')) &&
		!/password|passcode|otp|token|credit|card|cc-|cvv|username|one-time|pin\b/i.test([el.autocomplete, el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.labels?.[0]?.innerText].join(' '));
	const fields = [];
	const searches = [];
	for (const el of document.querySelectorAll('input,textarea')) {
		if (!usable(el)) continue;
		if (el.type === 'search' || el.name === 'q' || el.closest('[role=search]')) {
			searches.push(el);
			continue;
		}
		if (!['number','text','textarea','email','url'].includes(el.type) || !el.willValidate) continue;
		if (!el.required && !el.min && !el.max && el.minLength < 1 && el.maxLength < 0 && !['email','url'].includes(el.type)) continue;
		if (fields.length >= 5) continue;
		if (mark) el.dataset.qaseBoundary = String(fields.length);
		fields.push({ type: el.type, required: el.required, min: el.min, max: el.max, step: el.step,
			minLength: el.minLength, maxLength: el.maxLength, pattern: !!el.pattern, base: el.type === 'number' ? Number(el.getAttribute('value')) : 0 });
	}
	const results = [...document.querySelectorAll('[data-search-result], [data-product-name], [role=listitem], main article h2, main article h3')].filter(visible);
	const filter = searches.length === 1 && results.length >= 2 && results.length <= 50;
	if (mark && filter) {
		searches[0].dataset.qaseFilter = '1';
		results.slice(0, 50).forEach(el => { el.dataset.qaseResult = '1'; });
	}
	const add = [...document.querySelectorAll('button[type=button], button:not([type]), [role=button]')]
		.filter(el => visible(el) && !el.disabled && !el.form && /^add to (cart|bag|basket)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
	const badges = [...document.querySelectorAll('[data-cart-count],.cart-count,[aria-label="Cart count"]')].filter(visible);
	const cart = add.length === 1 && badges.length === 1 && /^\d+$/.test(badges[0].innerText.trim());
	if (mark && cart) {
		add[0].dataset.qaseAdd = '1';
		badges[0].dataset.qaseBadge = '1';
	}
	let quantity = false;
	for (const row of document.querySelectorAll('[data-cart-item],.cart-item,.cart__item,tr')) {
		const qty = row.querySelectorAll('input[type=number][name*=quant i],input[type=number][name*=qty i],input[type=number][aria-label*=quantity i]');
		const price = row.querySelectorAll('[data-unit-price],.unit-price');
		const total = row.querySelectorAll('[data-line-total],.line-total,[data-item-total]');
		if (qty.length !== 1 || price.length !== 1 || total.length !== 1 || ![qty[0],price[0],total[0]].every(visible)) continue;
		if (qty[0].readOnly || qty[0].disabled || row.querySelector('[data-discount],.discount')) continue;
		quantity = true;
		if (!mark) break;
		qty[0].dataset.qaseQty = '1';
		price[0].dataset.qasePrice = '1';
		total[0].dataset.qaseTotal = '1';
		break;
	}
	return { fields, filter, cart, quantity };
}

export function boundaryInputs(field) {
	const tests = [];
	const add = (name, value, valid) => tests.push({ name, value: String(value), valid });
	if (field.required) add('empty', '', false);
	if (field.type === 'number') {
		const step = Number(field.step) > 0 ? Number(field.step) : 1;
		const min = field.min === '' ? undefined : Number(field.min);
		const max = field.max === '' ? undefined : Number(field.max);
		if (Number.isFinite(min)) {
			add('below minimum', min - step, false);
			add('minimum', min, true);
		}
		if (Number.isFinite(max)) {
			const offset = (max - (min ?? Number(field.base || 0))) / step;
			if (field.step === 'any' || Math.abs(offset - Math.round(offset)) < 1e-8) add('maximum', max, true);
			add('above maximum', max + step, false);
		}
		return tests;
	}
	if (field.type === 'email' || field.type === 'url') {
		add('invalid format', 'invalid', false);
		const valid = field.type === 'email' ? 'qa@example.com' : 'https://example.com';
		if (!field.pattern && field.minLength <= valid.length && (field.maxLength < 0 || field.maxLength >= valid.length)) add('valid format', valid, true);
		return tests;
	}
	if (field.minLength > 1 && field.minLength <= 256) add('too short', 'a'.repeat(field.minLength - 1), false);
	if (!field.pattern && field.minLength > 0 && field.minLength <= 256) add('minimum length', 'a'.repeat(field.minLength), true);
	if (field.maxLength >= 0 && field.maxLength <= 256) {
		if (!field.pattern && field.maxLength > 0) add('maximum length', 'a'.repeat(field.maxLength), true);
		add('too long', 'a'.repeat(field.maxLength + 1), false);
	}
	if (field.required) add('whitespace only', '   ', undefined);
	if (!field.pattern && field.minLength <= 4 && (field.maxLength < 0 || field.maxLength >= 4)) add('Unicode', 'Café', true);
	return tests;
}

async function boundaries(page, inventory, record, checkTime) {
	let count = 0;
	for (const [index, field] of inventory.fields.entries()) {
		const target = page.locator('[data-qase-boundary="' + index + '"]');
		for (const test of boundaryInputs(field)) {
			if (++count > 20) return;
			checkTime();
			await target.fill(test.value, { timeout: 1200 });
			await target.blur({ timeout: 1200 });
			const rejected = await target.evaluate((el, value) =>
				!el.validity.valid || el.getAttribute('aria-invalid') === 'true' || el.value !== value, test.value);
			const expected = test.valid === undefined ? 'Observe whitespace handling' : test.valid ? 'Accept unchanged' : 'Reject or constrain';
			let state = 'observed';
			if (test.valid === false) state = rejected ? 'passed' : 'failed';
			if (test.valid === true) state = rejected ? 'inconclusive' : 'passed';
			record('Field ' + (index + 1) + ' (' + field.type + ') ' + test.name, expected,
				rejected ? 'Rejected or constrained' : 'Accepted unchanged', state);
		}
	}
}

async function filter(page, inventory, record) {
	const input = page.locator('[data-qase-filter="1"]');
	const cards = page.locator('[data-qase-result="1"]');
	const labels = (await cards.allInnerTexts()).map(text => text.trim().toLowerCase());
	const term = labels.flatMap(text => text.match(/[a-z]{4,24}/g) ?? []).find(word => labels.some(text => !text.includes(word)));
	if (!term) return;
	const query = async (value, condition) => {
		await input.fill(value, { timeout: 1500 });
		await page.waitForFunction(condition, { term, size: labels.length }, { timeout: 1800 }).catch(() => {});
	};
	const visible = () => page.locator('[data-qase-result="1"]:visible').allInnerTexts();
	await query(term, ({ size }) => [...document.querySelectorAll('[data-qase-result]')].filter(el => el.getClientRects().length).length < size);
	const matches = await visible();
	if (!matches.length || matches.length === labels.length || !matches.some(text => text.toLowerCase().includes(term))) return;
	record('Filter a known item', 'Retain a match and narrow the list', labels.length + ' → ' + matches.length, 'passed');
	await query('qase-no-match-74921', () => ![...document.querySelectorAll('[data-qase-result]')].some(el => el.getClientRects().length));
	const empty = !(await visible()).length;
	const feedback = await page.getByText(/no (results|matches|items|products)|nothing found|0 results/i).first().isVisible();
	record('No matches', 'Empty list with feedback', empty ? feedback ? 'Empty message shown' : 'Empty without confirmed feedback' : 'Items remain', empty && feedback ? 'passed' : 'inconclusive');
	await query('', ({ size }) => [...document.querySelectorAll('[data-qase-result]')].filter(el => el.getClientRects().length).length === size);
	const restored = (await visible()).map(text => text.trim().toLowerCase());
	const same = labels.length === restored.length && labels.every((item, index) => item === restored[index]);
	record('Clear filter', 'Restore original items and order', same ? 'List restored' : 'Original list differs', same ? 'passed' : 'inconclusive');
}

async function cart(page, inventory, record) {
	const badge = page.locator('[data-qase-badge="1"]');
	const before = Number(await badge.innerText());
	await page.locator('[data-qase-add="1"]').click({ timeout: 2000 });
	await page.waitForFunction(n => Number(document.querySelector('[data-qase-badge]')?.innerText) === n + 1, before, { timeout: 2000 }).catch(() => {});
	const after = Number(await badge.innerText());
	record('Add one item', 'Cart count increases by one', before + ' → ' + after, after === before + 1 ? 'passed' : 'inconclusive');
}

function cents(text) {
	const amount = text.trim().match(/^[₹$€£]?\s*(\d{1,8})(?:\.(\d{1,2}))?$/);
	return amount ? Number(amount[1]) * 100 + Number((amount[2] ?? '').padEnd(2, '0')) : undefined;
}

async function quantity(page, inventory, record) {
	const field = page.locator('[data-qase-qty="1"]');
	const total = page.locator('[data-qase-total="1"]');
	const initial = Number(await field.inputValue());
	const price = cents(await page.locator('[data-qase-price="1"]').innerText());
	if (!Number.isSafeInteger(initial) || initial < 1 || !price || cents(await total.innerText()) !== initial * price) return;
	if (!await field.evaluate(el => (!el.max || Number(el.max) > Number(el.value)) && (!el.step || el.step === '1'))) return;
	for (const n of [initial + 1, initial]) {
		await field.fill(String(n), { timeout: 1500 });
		await field.blur({ timeout: 1500 });
		await page.waitForFunction(expected => {
			const text = document.querySelector('[data-qase-total]')?.innerText ?? '';
			return Math.round(Number(text.replace(/^[₹$€£]\s*/, '')) * 100) === expected;
		}, price * n, { timeout: 1800 }).catch(() => {});
		const actual = cents(await total.innerText());
		const stable = Number(await field.inputValue()) === n && cents(await page.locator('[data-qase-price="1"]').innerText()) === price;
		record('Set quantity to ' + n, 'Line total ' + price * n + ' minor units', actual === undefined ? 'Unknown total' : 'Line total ' + actual + ' minor units',
			!stable || actual === undefined ? 'inconclusive' : actual === n * price ? 'passed' : 'failed');
	}
}

const definitions = [
	['boundaries', 'Field limits and formats', 'Check declared lengths, numeric bounds and formats on editable fields.', boundaries],
	['filter', 'Filter and restore results', 'Check a local searchable list with a known item, a missing term and a clear action.', filter],
	['cart', 'Cart count', 'Check the item count after adding one product in a disposable browser.', cart],
	['quantity', 'Cart quantity and line total', 'Increase the quantity, check the line total, then restore the starting quantity.', quantity]
];

export const caseTools = definitions.map(([feature, label, question, execute]) => ({
	id: 'case_' + feature, label, question, scope: 'views',
	applies: (obs, ctx) => ctx.discover && !obs.features.passwordFields && !!obs.features['case_' + feature],
	async run({ url, primary, deadline, signal }) {
		const cases = [];
		const candidates = [];
		const record = (step, expected, actual, state) => {
			cases.push({ id: feature, view: primary.label, step, expected, actual, state });
		};
		const checkTime = () => {
			signal?.throwIfAborted();
			if (Date.now() >= deadline) throw new Error('Case budget exhausted');
		};
		checkTime();
		const { page, log } = await primary.browser.openPage(primary.profile, { isolated: true });
		let blocked = false;
		try {
			await boundedStep(async () => {
				checkTime();
				const context = page.context();
				await context.routeWebSocket('**/*', socket => socket.close());
				await context.route('**/*', route => {
					if (['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) return route.fallback();
					return route.abort();
				});
				const response = await primary.browser.goto(page, url, log, { quietMs: 400 });
				if (!response?.ok() || !primary.browser.inScope(page.url())) return;
				await context.route('**/*', route => {
					const type = route.request().resourceType();
					if (['document', 'fetch', 'xhr'].includes(type)) blocked = true;
					return route.abort();
				});
				const inventory = await page.evaluate(inspectCases, true);
				if (feature === 'boundaries' ? !inventory.fields.length : !inventory[feature]) return;
				await primary.browser.interact(() => execute(page, inventory, record, checkTime));
				// Allow queued form handlers and debounced requests to register.
				await page.waitForTimeout(250);
			}, Math.max(1, Math.min(15000, deadline - Date.now())), signal);
		} catch (error) {
			record(label, question, error.name === 'TimeoutError' ? 'Time limit reached' : 'Interaction interrupted', 'inconclusive');
		} finally {
			await page.context().close().catch(() => {});
		}
		if (!cases.length) record(label, question, 'Could not establish a reliable starting state', 'inconclusive');
		for (const item of cases) {
			if (blocked && item.state !== 'observed') {
				item.state = 'inconclusive';
				item.actual += ' (request blocked during local check)';
			}
			if (item.state !== 'failed') continue;
			candidates.push(candidate({ url, viewport: primary.label, detector: 'cases.' + feature, category: feature === 'boundaries' ? 'forms' : 'functional',
				title: label + ' — ' + item.step, expected: item.expected, actual: item.actual, steps: ['Open ' + url, item.step],
				severity: 'medium', confidence: 0.85, data: { key: feature + '|' + item.step } }));
		}
		return { cases, candidates, evidence: [], tested: cases.length };
	}
}));
