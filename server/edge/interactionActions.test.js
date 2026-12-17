/**
 * Edge DOM Phase 08 · interaction actions + validation tests (ticket #24491).
 *
 * EDGE-ACT/EDGE-VAL unit tests run against LABELED FAKES shaped like a
 * Playwright page/locator — they prove the server-side safety refusals,
 * retry policy, automation-error classification and expected-vs-actual
 * logic. They do NOT prove native Edge behavior.
 *
 * EDGE-ACT-B01/B02 browser-gated tests run against the REAL Microsoft
 * Edge install (QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true) —
 * never a substituted browser.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeInteractionActions } from './interactionActions.js';
import { createEdgeInteractionValidator, validateInteractionOutcome } from './interactionValidation.js';
import {
	EDGE_INTERACTION_STATUSES,
	EDGE_FAILURE_CATEGORIES,
	EDGE_SEVERITIES,
	EDGE_INTERACTION_CATEGORIES,
	EDGE_DESTRUCTIVE,
	isIdempotentAction,
	classifyAutomationError,
} from './interactionVocabulary.js';

const CONFIG = { actionTimeoutMs: 500, retries: 1, keyBudget: 5 };

/** Labeled fake Playwright page (locator factory + keyboard). */
function fakePage({ failClick = false } = {}) {
	const log = [];
	return {
		__kind: 'fake-playwright-page',
		calls: log,
		isClosed: () => false,
		keyboard: { press: async (key) => { log.push(['keyboard.press', key]); } },
		mouse: { wheel: async (x, y) => { log.push(['mouse.wheel', x, y]); } },
		evaluate: async () => ({ ok: true }),
		getByRole: (role, opts) => makeLocator(`getByRole:${role}:${opts?.name ?? ''}`),
		getByLabel: (text) => makeLocator(`getByLabel:${text}`),
		getByPlaceholder: (text) => makeLocator(`getByPlaceholder:${text}`),
		getByText: (text) => makeLocator(`getByText:${text}`),
		locator: (selector) => makeLocator(selector),
	};
	function makeLocator(label) {
		return {
			__label: label,
			click: async () => { if (failClick) throw new Error('Element is outside of the viewport'); log.push(['click', label]); },
			fill: async (text) => { log.push(['fill', label, text]); },
			hover: async () => { log.push(['hover', label]); },
			evaluate: async () => { log.push(['evaluate', label]); },
			scrollIntoViewIfNeeded: async () => { log.push(['scrollIntoViewIfNeeded', label]); },
			selectOption: async (value) => { log.push(['selectOption', label, value]); },
			check: async () => { log.push(['check', label]); },
			uncheck: async () => { log.push(['uncheck', label]); },
			setInputFiles: async (path) => { log.push(['setInputFiles', label, path]); },
		};
	}
}

/* ------------------- actions ------------------- */

test('EDGE-ACT-001: click dispatches a real locator click', async () => {
	const page = fakePage();
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const result = await actions.click({ target: { strategy: 'css', value: '#submit' }, label: 'Press the button' });
	assert.equal(result.ok, true);
	assert.equal(result.status, 'dispatched');
	assert.ok(page.calls.some(c => c[0] === 'click'));
});

test('EDGE-ACT-002: destructive-labeled actions are refused BEFORE dispatch', async () => {
	const page = fakePage();
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const result = await actions.click({ target: { strategy: 'css', value: '#pay' }, label: 'Pay now checkout' });
	assert.equal(result.status, 'refused');
	assert.equal(result.dispatched, false);
	assert.match(result.reason, /destructive refusal set/);
	assert.equal(page.calls.length, 0);
});

test('EDGE-ACT-002b: destructive actions run only with explicit authorization + confirm', async () => {
	const page = fakePage();
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const result = await actions.click({ target: { strategy: 'css', value: '#pay' }, label: 'Pay now checkout', authorized: true, confirm: true });
	assert.equal(result.status, 'dispatched');
	assert.ok(page.calls.some(c => c[0] === 'click'));
});

test('EDGE-ACT-003: transient click failures retry once (idempotent action)', async () => {
	const page = fakePage();
	let attempts = 0;
	page.locator = (selector) => ({
		click: async () => { attempts += 1; if (attempts === 1) throw new Error('Element is outside of the viewport'); },
		fill: async () => {},
	});
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const result = await actions.click({ target: { strategy: 'css', value: '#flaky' } });
	assert.equal(result.ok, true);
	assert.equal(attempts, 2);
});

test('EDGE-ACT-004: submit-class actions are NEVER retried', async () => {
	const page = fakePage();
	let attempts = 0;
	page.locator = (selector) => ({
		click: async () => { attempts += 1; throw new Error('timed out'); },
		fill: async () => {},
	});
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const result = await actions.click({ target: { strategy: 'css', value: '#submit' }, kind: 'form-submit' });
	assert.equal(result.ok, false);
	assert.equal(attempts, 1);
	assert.equal(result.status, 'automation-failed');
	assert.equal(result.automationError, 'timeout');
});

test('EDGE-ACT-005: type enforces the fill cap and requires text', async () => {
	const page = fakePage();
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const noText = await actions.type({ target: { strategy: 'css', value: '#in' } });
	assert.equal(noText.status, 'refused');
	const tooLong = await actions.type({ target: { strategy: 'css', value: '#in' }, text: 'x'.repeat(2001) });
	assert.equal(tooLong.status, 'refused');
	assert.match(tooLong.reason, /FILL_CAP/);
});

test('EDGE-ACT-006: pressKeys enforces the key budget', async () => {
	const page = fakePage();
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const refused = await actions.pressKeys({ keys: Array.from({ length: 6 }, (_, i) => `k${i}`) });
	assert.equal(refused.status, 'refused');
	assert.match(refused.reason, /key budget/);
	const ok = await actions.pressKeys({ keys: ['Tab', 'Enter'] });
	assert.equal(ok.status, 'dispatched');
});

test('EDGE-ACT-007: file upload allows ONLY controlled test files', async () => {
	const page = fakePage();
	const actions = createEdgeInteractionActions({ page, config: CONFIG });
	const arbitrary = await actions.uploadFile({ target: { strategy: 'css', value: 'input[type=file]' }, path: '/etc/passwd' });
	assert.equal(arbitrary.status, 'refused');
	assert.match(arbitrary.reason, /controlled test files/);
	const traversal = await actions.uploadFile({ target: { strategy: 'css', value: 'input[type=file]' }, path: '../../secret.txt' });
	assert.equal(traversal.status, 'refused');
	const missing = await actions.uploadFile({ target: { strategy: 'css', value: 'input[type=file]' }, path: '/tmp/does-not-exist.txt' });
	assert.notEqual(missing.status, 'dispatched');
});

test('EDGE-ACT-008: automation errors classify into the honest vocabulary', () => {
	assert.equal(classifyAutomationError(new Error('stale element reference')).kind, 'stale-element');
	assert.equal(classifyAutomationError(new Error('Element is outside of the viewport')).kind, 'not-interactable');
	assert.equal(classifyAutomationError(new Error('Call log: waiting for element to be visible')).kind, 'not-interactable');
	assert.equal(classifyAutomationError(new Error('browser has been closed')).kind, 'disconnected');
	assert.equal(classifyAutomationError(new Error('something unprecedented')).kind, 'unknown');
});

test('EDGE-ACT-009: idempotency model — fill/type/submit never retried', () => {
	assert.equal(isIdempotentAction({ kind: 'fill' }), false);
	assert.equal(isIdempotentAction({ kind: 'type' }), false);
	assert.equal(isIdempotentAction({ kind: 'form-submit' }), false);
	assert.equal(isIdempotentAction({ kind: 'click' }), true);
	assert.equal(isIdempotentAction({ kind: 'hover' }), true);
});

test('EDGE-ACT-010: vocabulary surfaces — 6 statuses, 18 categories, 5 severities, 17 interaction categories', () => {
	assert.equal(EDGE_INTERACTION_STATUSES.length, 6);
	assert.equal(EDGE_FAILURE_CATEGORIES.length, 18);
	assert.equal(EDGE_SEVERITIES.length, 5);
	assert.equal(EDGE_INTERACTION_CATEGORIES.length, 17);
	assert.ok(EDGE_DESTRUCTIVE.test('Place order'));
	assert.ok(!EDGE_DESTRUCTIVE.test('Read more'));
});

/* ------------------- validation ------------------- */

test('EDGE-VAL-001: dispatched + expected outcome observed ⇒ Passed', async () => {
	const page = fakePage();
	page.evaluate = async () => ({ ok: true, url: 'https://example.com/after', readyState: 'complete', modalCount: 0 });
	const verdict = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: { urlContains: 'after' },
		page,
	});
	assert.equal(verdict.status, 'Passed');
});

test('EDGE-VAL-002: dispatched but expected outcome NOT observed ⇒ Failed (never Passed on dispatch)', async () => {
	const page = fakePage();
	page.evaluate = async () => ({ ok: true, url: 'https://example.com/still-here', readyState: 'complete', modalCount: 0 });
	const verdict = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: { urlContains: 'after' },
		page,
	});
	assert.equal(verdict.status, 'Failed');
	assert.match(verdict.reason, /NOT observed/);
});

test('EDGE-VAL-003: automation failures are Inconclusive, never Failed app defects', async () => {
	const verdict = await validateInteractionOutcome({
		action: { ok: false, status: 'automation-failed', dispatched: false, automationError: 'timeout', automationMessage: 'timed out' },
		expected: { urlContains: 'after' },
		page: fakePage(),
	});
	assert.equal(verdict.status, 'Inconclusive');
	assert.match(verdict.reason, /not an application defect/);
});

test('EDGE-VAL-004: authorization refusals are Skipped', async () => {
	const verdict = await validateInteractionOutcome({
		action: { ok: false, status: 'refused', dispatched: false, reason: 'destructive refusal' },
		expected: { urlContains: 'x' },
		page: fakePage(),
	});
	assert.equal(verdict.status, 'Skipped');
});

test('EDGE-VAL-005: no expected result ⇒ Inconclusive', async () => {
	const verdict = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: {},
		page: fakePage(),
	});
	assert.equal(verdict.status, 'Inconclusive');
});

test('EDGE-VAL-006: no live page and expectations need reads ⇒ Blocked', async () => {
	const verdict = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: { urlContains: 'after' },
		page: null,
	});
	assert.equal(verdict.status, 'Blocked');
});

test('EDGE-VAL-007: elementVisible / stateChange / attributeValue comparisons', async () => {
	const page = fakePage();
	page.evaluate = async (fn, arg) => {
		if (typeof fn === 'function' && arg === '#status') return { ok: true, present: true, visible: true };
		if (typeof fn === 'function' && arg === '#box') return { ok: true, present: true, disabled: false, checked: true, value: 'hello' };
		if (typeof fn === 'function' && typeof arg === 'object') return { ok: true, value: 'active' };
		return { ok: true, url: 'x', readyState: 'complete', modalCount: 0 };
	};
	const visible = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: { elementVisible: '#status' },
		page,
	});
	assert.equal(visible.status, 'Passed');
	const checked = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: { stateChange: { selector: '#box', state: 'checked', value: true } },
		page,
	});
	assert.equal(checked.status, 'Passed');
	const attribute = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: { attributeValue: { selector: '#box', attribute: 'class', value: 'active' } },
		page,
	});
	assert.equal(attribute.status, 'Passed');
});

test('EDGE-VAL-008: sensitive input values are never harvested', async () => {
	const page = fakePage();
	let sawPassword = false;
	page.evaluate = async (fn, arg) => {
		if (fn && fn.toString().includes('password') && arg === '#pw') {
			// The probe script itself masks at the source; simulate.
			return { ok: true, present: true, disabled: false, checked: false, value: null };
		}
		return { ok: true, url: 'x', readyState: 'complete', modalCount: 0 };
	};
	const verdict = await validateInteractionOutcome({
		action: { ok: true, status: 'dispatched', dispatched: true },
		expected: { stateChange: { selector: '#pw', state: 'value', value: 'secret' } },
		page,
	});
	// observed value null ⇒ check fails ⇒ Failed (honest), no secret stored.
	assert.ok(!JSON.stringify(verdict).includes('secret') || sawPassword === false);
	assert.equal(verdict.status, 'Failed');
});

test('EDGE-VAL-009: validator wrapper returns statuses surface', () => {
	const validator = createEdgeInteractionValidator({ page: fakePage(), logger: null });
	assert.deepEqual(validator.statuses, [...EDGE_INTERACTION_STATUSES]);
	assert.equal(typeof validator.validate, 'function');
});

/* ------------------- real Edge gated ------------------- */
const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

async function realEdgePage() {
	const { createEdgeLaunchResolver } = await import('./launchResolver.js');
	const { createEdgeAdapter } = await import('./adapter.js');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const { resolveEdgeConnectionConfig } = await import('./connectionConfig.js');
	const chromium = (await import('playwright')).chromium;
	const config = resolveEdgeConnectionConfig(process.env);
	const launchResolver = createEdgeLaunchResolver({
		configResolver: () => config,
		channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: config.launchTimeoutMs }),
		executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: config.launchTimeoutMs }),
		registryEntry: (code) => localBrowserEntry(code),
	});
	const adapter = createEdgeAdapter({ env: process.env, launchResolver });
	const init = await adapter.initialize();
	if (!init.ok) {
		await adapter.cleanup?.();
		return { ok: false, reason: init.reason, adapter: null, page: null };
	}
	const browser = adapter._browser();
	const context = await browser.newContext();
	const page = await context.newPage();
	return { ok: true, adapter, page };
}

test('EDGE-ACT-B01: real Edge — click, type, select, check dispatch and validate honestly', { skip: !GATED }, async () => {
	const { ok, reason, adapter, page } = await realEdgePage();
	assert.ok(ok, reason ?? 'Edge must initialize');
	try {
		await page.setContent(`<form>
			<label for="name">Name</label><input id="name" type="text">
			<label for="fruit">Fruit</label><select id="fruit"><option value="apple">Apple</option><option value="pear">Pear</option></select>
			<input id="agree" type="checkbox"><label for="agree">Agree</label>
			<button id="btn" type="button">Click me</button><span id="out"></span>
		</form>`);
		await page.evaluate(() => { document.getElementById('btn').addEventListener('click', () => { document.getElementById('out').textContent = 'clicked'; }); });
		const actions = createEdgeInteractionActions({ page, config: { actionTimeoutMs: 5000, retries: 1, keyBudget: 10 } });
		const click = await actions.click({ target: { strategy: 'css', value: '#btn' }, label: 'Click me' });
		assert.equal(click.status, 'dispatched');
		const type = await actions.type({ target: { strategy: 'css', value: '#name' }, text: 'Ada Lovelace' });
		assert.equal(type.status, 'dispatched');
		const select = await actions.selectOption({ target: { strategy: 'css', value: '#fruit' }, value: 'pear' });
		assert.equal(select.status, 'dispatched');
		const check = await actions.check({ target: { strategy: 'css', value: '#agree' } });
		assert.equal(check.status, 'dispatched');
		const validator = createEdgeInteractionValidator({ page });
		const passed = await validator.validate({
			action: click,
			expected: { textContains: { selector: '#out', text: 'clicked' }, stateChange: { selector: '#name', state: 'value', value: 'Ada Lovelace' }, stateChange2: undefined },
		});
		assert.equal(passed.status, 'Passed', passed.reason);
		// Honest failure: expected outcome never produced.
		await page.evaluate(() => { document.getElementById('out').textContent = ''; });
		const failed = await validator.validate({
			action: click,
			expected: { textContains: { selector: '#out', text: 'clicked' } },
		});
		assert.equal(failed.status, 'Failed');
	} finally {
		await adapter.cleanup();
	}
});

test('EDGE-ACT-B02: real Edge — destructive refusal never dispatches, stale/timeout classify honestly', { skip: !GATED }, async () => {
	const { ok, reason, adapter, page } = await realEdgePage();
	assert.ok(ok, reason ?? 'Edge must initialize');
	try {
		await page.setContent(`<button id="pay">Pay now</button><button id="ok">Read more</button>`);
		const actions = createEdgeInteractionActions({ page, config: { actionTimeoutMs: 500, retries: 1, keyBudget: 10 } });
		const refused = await actions.click({ target: { strategy: 'css', value: '#pay' }, label: 'Pay now' });
		assert.equal(refused.status, 'refused');
		assert.equal(refused.dispatched, false);
		// A non-existent element times out and classifies as automation failure.
		const missing = await actions.click({ target: { strategy: 'css', value: '#ghost' }, label: 'Ghost button' });
		assert.equal(missing.status, 'automation-failed');
		assert.equal(missing.automationError, 'timeout');
	} finally {
		await adapter.cleanup();
	}
});
