import { candidate } from '../findings.js';

// Stop waiting on a stuck tab even if its renderer cannot service evaluate().
async function boundedStep(work, ms, signal) {
	signal?.throwIfAborted();
	let timer, abort;
	try {
		const limit = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new DOMException('Step timed out', 'TimeoutError')), ms);
			abort = () => reject(signal.reason);
			signal?.addEventListener('abort', abort, { once: true });
		});
		return await Promise.race([work(), limit]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', abort);
	}
}

// One inventory for discovery and execution. No field values leave the page.
export function inspectCases(mark = false) {
	if (mark) {
		for (const key of ['boundary', 'filter', 'result']) {
			const name = 'data-qase-' + key;
			document.querySelectorAll('[' + name + ']').forEach(el => el.removeAttribute(name));
		}
	}
	const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
	const usable = el => visible(el) && !el.matches(':disabled,[readonly],[aria-disabled=true]') && !el.value &&
		!el.closest('[role=dialog], [aria-modal=true]') &&
		!Array.from(el.form?.elements ?? []).some(field => field.matches('input[type=password],input[autocomplete*=one-time-code],input[autocomplete*="cc-"],input[autocomplete=username]')) &&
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
	return { fields, filter };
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

const definitions = [
	['boundaries', 'Field limits and formats', 'Check declared lengths, numeric bounds and formats on editable fields.', boundaries],
	['filter', 'Filter and restore results', 'Check a local searchable list with a known item, a missing term and a clear action.', filter],
];

export const caseTools = definitions.map(([feature, label, question, execute]) => ({
	id: 'case_' + feature, label, question, independent: true,
	applies: (obs, ctx) => ctx.allowLocalCases && !obs.features.passwordFields && !!obs.features['case_' + feature],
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
		const { page, log } = await primary.browser.openPage(primary.profile, { isolated: true, anonymous: true });
		let blocked = false;
		try {
			await boundedStep(async () => {
				checkTime();
				const context = page.context();
				await context.routeWebSocket('**/*', socket => socket.close());
				await context.route('**/*', route => {
					if (['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) return route.fallback();
					blocked = true;
					return route.abort();
				});
				const response = await primary.browser.goto(page, url, log, { quietMs: 400 });
				if (!response?.ok() || !primary.browser.inScope(page.url()) || page.url() !== url || blocked) return;
				if (await page.locator('input[type=password], [aria-modal=true], [role=dialog], dialog[open]').filter({ visible: true }).count()) return;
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
		const tested = cases.filter(item => ['passed', 'failed'].includes(item.state)).length;
		const evidence = cases.map(item => item.view + ' · ' + item.step + ' · ' + item.state + ' · Expected ' + item.expected + ' · Observed ' + item.actual);
		return { cases, candidates, evidence, tested,
			...(!tested || cases.some(item => item.state === 'inconclusive') ? { inconclusive: label + ' could not be fully verified locally.' } : {}) };
	}
}));
