/**
 * Safari DOM Intelligence Engine — Phase 08 domain interaction services
 * tests (ticket #24035; SAF-INT-0843+ series).
 *
 * Labeled-fake conventions (interactionFoundation.test.js):
 *   - fakeFacade answers probe scripts from a scriptable table (strategies
 *     parsed via regex; JSON.stringify-escaped quotes handled);
 *   - fakeManager mirrors webDriverManager.execute envelopes
 *     ({ok,status:'initialized',data:{value}} on success);
 *   - fake actions/wait/validator/diff return structured records the
 *     domain layer must thread honestly into step records.
 *   In-page/effect parts of the same domains run against real WebKit in
 *   interactionDomains.webkit.browser.test.js (separate file — known
 *   node --test batching false-failure).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createSafariInteractionDomains, SAFARI_DOMAIN_KEYS, maskInputValue } from './interactionDomains.js';
import { createSafariWaitEngine } from './interactionWait.js';
import { Key } from 'selenium-webdriver/lib/input.js';

const CONFIG = {
	stepTimeoutMs: 5000,
	pollIntervalMs: 100,
	retries: 1,
	allowExternalNavigation: false,
	keyBudget: 25,
};

/** Labeled fake facade: probe table keyed by recognizable script fragments. */
function fakeFacade(table = {}, url = 'https://app.test/page') {
	return {
		evaluate: async (script) => {
			const text = String(script);
			if (text.includes('location.href') && text.includes('readyState')) {
				return { ok: true, url: table.__url ?? url, readyState: 'complete', title: 'Page' };
			}
			// Locator probes: parse STRATEGY/VALUE.
			const strategy = /STRATEGY\s*=\s*JSON\.parse\("((?:[^"\\]|\\.)*)"\)/.exec(text);
			const value = /VALUE\s*=\s*JSON\.parse\("((?:[^"\\]|\\.)*)"\)/.exec(text);
			if (strategy && value) {
				const key = `${JSON.parse(`"${strategy[1]}"`)}|${JSON.parse(`"${value[1]}"`)}`;
				const row = table[key];
				if (!row) return { ok: true, found: 0, count: 0, matches: [], restrictions: [] };
				if (row.error) throw new Error(row.error);
				return { ok: true, found: row.count, count: row.count, matches: row.matches, restrictions: [] };
			}
			// Anchor attribute probe.
			if (text.includes('el.href') || text.includes("getAttribute('target')") || text.includes('target')) {
				if (table.__anchor) return table.__anchor;
				return { ok: true, found: false };
			}
			// Form validation probe.
			if (text.includes('checkValidity')) return table.__validation ?? { ok: true, controls: [] };
			// Generic element probe (visible/state).
			return { ok: true, present: true, visible: true, disabled: false, checked: false, value: null };
		},
	};
}

function element(overrides = {}) {
	return {
		tagName: 'BUTTON', id: 'login-button', classes: ['btn'], name: null,
		accessibleName: 'Log in', role: 'button', type: 'button',
		rect: { x: 10, y: 10, width: 100, height: 40 },
		visible: true, attached: true, disabled: false, readOnly: false,
		value: null, text: 'Log in', contextId: 'document', shadowHost: false,
		...overrides,
	};
}

function fakeManager({ findBehavior } = {}) {
	return {
		execute: async (label, operation) => {
			if (label === 'find element' && findBehavior) {
				const outcome = findBehavior();
				if (outcome?.error) return { ok: false, status: 'connection_failed', reason: String(outcome.error) };
				return { ok: true, status: 'initialized', data: { value: outcome?.handle ?? { __webElement: true } } };
			}
			const driver = { __driver: true, findElement: async () => ({ __webElement: true }) };
			const value = await operation(driver);
			return { ok: true, status: 'initialized', data: { value } };
		},
	};
}

function fakeActions(overrides = {}) {
	const calls = [];
	return {
		calls,
		click: async (p) => { calls.push(['click', p]); if (overrides.click) return overrides.click(p); return { ok: true, status: 'dispatched', dispatched: true }; },
		type: async (p) => { calls.push(['type', p]); if (overrides.type) return overrides.type(p); return { ok: true, status: 'dispatched', dispatched: true }; },
		pressKey: async (p) => { calls.push(['pressKey', p]); if (overrides.pressKey) return overrides.pressKey(p); return { ok: true, status: 'dispatched', dispatched: true }; },
		hover: async (p) => { calls.push(['hover', p]); return { ok: true, status: 'dispatched', dispatched: true }; },
		focus: async (p) => { calls.push(['focus', p]); return { ok: true, status: 'dispatched', dispatched: true }; },
		scrollToElement: async (p) => { calls.push(['scrollToElement', p]); return { ok: true, status: 'dispatched', dispatched: true }; },
		scrollWindow: async (p) => { calls.push(['scrollWindow', p]); return { ok: true, status: 'dispatched', dispatched: true }; },
		selectOption: async (p) => { calls.push(['selectOption', p]); return { ok: true, status: 'dispatched', dispatched: true }; },
	};
}

function fakeWait() {
	return {
		waitFor: async (condition, params) => ({ ok: true, status: 'met', condition, params, polls: 1, elapsedMs: 5 }),
	};
}

function fakeValidator(overrides = {}) {
	return {
		validate: async (params) => {
			if (overrides.validate) return overrides.validate(params);
			const action = params.action;
			if (action?.status === 'refused') return { status: 'Skipped', reason: action.reason, evidence: { refused: true } };
			if (action?.status === 'automation-failed') return { status: 'Error', reason: action.reason, evidence: { automationError: action.automationError } };
			if (action?.status === 'action-threw') return { status: 'Error', reason: action.reason, evidence: {} };
			const expected = params.expected;
			if (!expected || Object.keys(expected).length === 0) return { status: 'Needs Review', reason: 'No expectation.', evidence: {} };
			return { status: 'Passed', reason: 'Expected outcome observed.', evidence: { dispatched: true } };
		},
	};
}

function domains({ table, actions, validator, wait, findBehavior, diff, url, config } = {}) {
	return createSafariInteractionDomains({
		locator: { resolve: async (definition) => {
			const key = `${definition.strategy}|${definition.value}`;
			const row = table?.[key];
			if (!row) return { ok: false, status: 'not-found', reason: 'no fixture', tried: [definition] };
			if (row.count > 1) return { ok: false, status: 'ambiguous', reason: `${row.count} matches`, count: row.count };
			return { ok: true, status: 'resolved', element: row.matches[0], strategy: definition.strategy, tried: [definition] };
		} },
		actions: actions ?? fakeActions(),
		wait: wait ?? fakeWait(),
		validator: validator ?? fakeValidator(),
		diff: diff ?? null,
		facade: fakeFacade(table ?? {}, url),
		manager: fakeManager({ findBehavior }),
		config: { ...CONFIG, ...(config ?? {}) },
		logger: { event: () => {}, warn: () => {} },
	});
}

const BUTTON_ROW = { count: 1, matches: [element()] };
const BASE_TABLE = { 'id|login-button': BUTTON_ROW };

// ---------------------------------------------------------------- masks

describe('maskInputValue (SAF-INT-0843)', () => {
	test('0843a password values are masked, never stored', () => {
		assert.equal(maskInputValue('hunter2-secret', 'password'), '[masked]');
		assert.equal(maskInputValue('hunter2-secret', 'PASSWORD'), '[masked]');
	});
	test('0843b hidden inputs are masked too', () => {
		assert.equal(maskInputValue('csrf-token', 'hidden'), '[masked]');
	});
	test('0843c normal values pass through, 120-char cap', () => {
		assert.equal(maskInputValue('hello', 'text'), 'hello');
		const long = 'x'.repeat(150);
		assert.equal(maskInputValue(long, 'text').length, 121); // 120 + ellipsis
	});
});

// --------------------------------------------------------- construction

describe('domain service construction (SAF-INT-0844)', () => {
	test('0844a requires locator, actions, wait, validator, facade, manager, config', () => {
		const base = { locator: { resolve: async () => ({}) }, actions: fakeActions(), wait: fakeWait(), validator: fakeValidator(), facade: fakeFacade(), manager: fakeManager(), config: CONFIG };
		assert.throws(() => createSafariInteractionDomains({ ...base, locator: null }), /element locator/);
		assert.throws(() => createSafariInteractionDomains({ ...base, actions: null }), /action dispatcher/);
		assert.throws(() => createSafariInteractionDomains({ ...base, wait: null }), /wait engine/);
		assert.throws(() => createSafariInteractionDomains({ ...base, validator: null }), /validation engine/);
		assert.throws(() => createSafariInteractionDomains({ ...base, facade: null }), /page facade/);
		assert.throws(() => createSafariInteractionDomains({ ...base, manager: null }), /WebDriver manager/);
		assert.throws(() => createSafariInteractionDomains({ ...base, config: null }), /interaction config/);
	});

	test('0844b run() rejects unknown interaction types honestly', async () => {
		const svc = domains({});
		const result = await svc.run({ type: 'time-travel', locator: { strategy: 'id', value: 'x' } });
		assert.equal(result.status, 'Error');
		assert.match(result.reason, /Unknown interaction type "time-travel"/);
	});
});

// ------------------------------------------------------------- button

describe('button domain (SAF-INT-0845)', () => {
	test('0845a happy path: locate → dispatch → validate → record Passed', async () => {
		const actions = fakeActions();
		const svc = domains({ table: BASE_TABLE, actions });
		const result = await svc.run({
			type: 'button', testCaseId: 'INT-001', locator: { strategy: 'id', value: 'login-button' },
			expected: { elementVisible: '#panel' },
		});
		assert.equal(result.status, 'Passed');
		assert.equal(result.testCaseId, 'INT-001');
		assert.equal(result.interactionType, 'button');
		assert.equal(result.element.id, 'login-button');
		assert.equal(actions.calls.length, 1);
		assert.equal(actions.calls[0][0], 'click');
		assert.equal(result.startUrl, 'https://app.test/page');
	});

	test('0845b ambiguity → Blocked, never auto-picked', async () => {
		const table = { 'className|btn': { count: 3, matches: [] } };
		const actions = fakeActions();
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'button', locator: { strategy: 'className', value: 'btn' } });
		assert.equal(result.status, 'Blocked');
		assert.match(result.reason, /ambiguity|ambiguous/i);
		assert.equal(actions.calls.length, 0, 'no dispatch on ambiguous locator');
	});

	test('0845c not-found → Blocked with honest reason', async () => {
		const svc = domains({ table: {} });
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'ghost' } });
		assert.equal(result.status, 'Blocked');
	});

	test('0845d automation failure on click → Error (not app defect)', async () => {
		const svc = domains({
			table: BASE_TABLE,
			actions: fakeActions({ click: () => ({ ok: false, status: 'automation-failed', dispatched: false, automationError: 'stale-element', automationMessage: 'element detached' }) }),
			validator: fakeValidator(),
		});
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'login-button' } });
		// The validator maps automation-failed → Error
		const v = await fakeValidator().validate({ action: { status: 'automation-failed', automationError: 'stale-element', reason: 'x' } });
		assert.equal(result.status, 'Error');
		assert.equal(result.automationError, 'stale-element');
	});

	test('0845e findElement handle failure → Error, honest automation reason', async () => {
		const svc = domains({ table: BASE_TABLE, findBehavior: () => ({ error: 'stale after probe' }) });
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'login-button' } });
		assert.equal(result.status, 'Error');
		assert.match(result.reason, /live WebDriver handle could not be re-found/);
		assert.match(result.reason, /automation limitation/);
	});
});

// -------------------------------------------------------------- link

describe('link domain (SAF-INT-0846)', () => {
	test('0846a same-origin link click dispatches', async () => {
		const actions = fakeActions();
		const table = {
			'cssSelector|a.next': { count: 1, matches: [element({ tagName: 'A', id: 'next', accessibleName: 'Next page' })] },
			__anchor: { ok: true, found: true, href: 'https://app.test/next', target: null },
		};
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'link', locator: { strategy: 'cssSelector', value: 'a.next' } });
		// No expected result defined ⇒ Needs Review is the HONEST status
		// (prompt §4); the click itself dispatched and is recorded.
		assert.equal(result.status, 'Needs Review');
		assert.equal(result.actionStatus, 'dispatched');
		assert.equal(actions.calls.length, 1);
	});

	test('0846b external link → refused BEFORE dispatch when allowExternalNavigation=false', async () => {
		const actions = fakeActions();
		const table = {
			'cssSelector|a.ext': { count: 1, matches: [element({ tagName: 'A', id: 'ext' })] },
			__anchor: { ok: true, found: true, href: 'https://evil.example.test/phish', target: null },
		};
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'link', locator: { strategy: 'cssSelector', value: 'a.ext' } });
		assert.equal(result.status, 'Skipped');
		assert.equal(actions.calls.length, 0, 'external link must NOT dispatch');
		assert.match(result.reason, /refused before dispatch/);
	});

	test('0846c target=_blank dispatches with new-tab note (run layer owns the tab)', async () => {
		const actions = fakeActions();
		const table = {
			'cssSelector|a.blank': { count: 1, matches: [element({ tagName: 'A', id: 'blank' })] },
			__anchor: { ok: true, found: true, href: 'https://app.test/docs', target: '_blank' },
		};
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'link', locator: { strategy: 'cssSelector', value: 'a.blank' }, expected: { noNavigation: true } });
		assert.equal(result.status, 'Passed');
		assert.equal(actions.calls.length, 1);
		assert.match(result.actionNote ?? '', /new tab\/window is handled by the run layer/);
	});
});

// ------------------------------------------------------------- input

describe('input domain (SAF-INT-0847)', () => {
	test('0847a typed text is masked in the record when input type is password', async () => {
		const actions = fakeActions();
		const table = { 'id|pw': { count: 1, matches: [element({ tagName: 'INPUT', id: 'pw', type: 'password', value: null })] } };
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'input', locator: { strategy: 'id', value: 'pw' }, text: 's3cret!' });
		// no expected result ⇒ Needs Review (honest); masking asserted regardless
		assert.equal(result.status, 'Needs Review');
		assert.equal(result.actionStatus, 'dispatched');
		assert.equal(result.maskedInput, '[masked]');
		// the raw text never appears anywhere in the record
		assert.ok(!JSON.stringify(result).includes('s3cret!'), 'raw password text leaked into the record');
	});

	test('0847b readonly input as plain input step → Blocked precondition', async () => {
		const actions = fakeActions();
		const table = { 'id|ro': { count: 1, matches: [element({ tagName: 'INPUT', id: 'ro', readOnly: true })] } };
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'input', locator: { strategy: 'id', value: 'ro' }, text: 'x' });
		assert.equal(result.status, 'Blocked');
		assert.match(result.reason, /read-only/);
		assert.equal(actions.calls.length, 0);
	});

	test('0847c readonly-input step type dispatches BY DESIGN and records non-effect intent', async () => {
		const actions = fakeActions();
		const table = { 'id|ro': { count: 1, matches: [element({ tagName: 'INPUT', id: 'ro', readOnly: true, type: 'text' })] } };
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'readonly-input', locator: { strategy: 'id', value: 'ro' }, text: 'probe' });
		assert.equal(actions.calls.length, 1, 'readonly-input dispatches by design');
		assert.equal(result.expectedNoEffect, true);
		assert.equal(result.maskedInput, 'probe');
	});
});

// ------------------------------------------------------- disabled control

describe('disabled-control domain (SAF-INT-0848)', () => {
	test('0848a disabled button click dispatches BY DESIGN (INT-002: observe non-effect)', async () => {
		const actions = fakeActions();
		const table = { 'id|pay': { count: 1, matches: [element({ id: 'pay', disabled: true })] } };
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'disabled-control', locator: { strategy: 'id', value: 'pay' } });
		assert.equal(actions.calls.length, 1, 'disabled-control dispatches by design');
		assert.equal(result.expectedNoEffect, true);
	});

	test('0848b plain button step at a disabled target → Blocked precondition', async () => {
		const actions = fakeActions();
		const table = { 'id|pay': { count: 1, matches: [element({ id: 'pay', disabled: true })] } };
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'pay' } });
		assert.equal(result.status, 'Blocked');
		assert.match(result.reason, /disabled/);
		assert.equal(actions.calls.length, 0);
	});

	test('0848c hidden target → Blocked, no dispatch', async () => {
		const actions = fakeActions();
		const table = { 'id|hid': { count: 1, matches: [element({ id: 'hid', visible: false })] } };
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'hid' } });
		assert.equal(result.status, 'Blocked');
		assert.equal(actions.calls.length, 0);
	});
});

// ------------------------------------------------------------ keyboard

describe('keyboard domain (SAF-INT-0849)', () => {
	test('0849a Tab key dispatches a single W3C Actions key command', async () => {
		const actions = fakeActions();
		const svc = domains({ actions });
		const result = await svc.run({ type: 'key', key: 'tab' });
		assert.equal(actions.calls.length, 1);
		assert.equal(actions.calls[0][0], 'pressKey');
		assert.equal(actions.calls[0][1].key, Key.TAB);
		assert.equal(result.actionStatus, 'dispatched');
	});

	test('0849b shift-tab dispatches the compound key', async () => {
		const actions = fakeActions();
		const svc = domains({ actions });
		const result = await svc.run({ type: 'key', key: 'shift-tab' });
		assert.equal(actions.calls[0][1].key, Key.TAB);
		assert.equal(actions.calls[0][1].compound, Key.SHIFT + Key.TAB);
	});

	test('0849c the full prompt §2 key vocabulary is supported', () => {
		const expected = ['tab', 'shift-tab', 'enter', 'space', 'escape', 'arrowUp', 'arrowDown', 'arrowLeft', 'arrowRight', 'home', 'end', 'pageUp', 'pageDown'];
		assert.deepEqual(Object.keys(SAFARI_DOMAIN_KEYS), expected);
	});

	test('0849d unknown key is refused before dispatch (honest, enumerated)', async () => {
		const actions = fakeActions();
		const svc = domains({ actions });
		const result = await svc.run({ type: 'key', key: 'meta-shift-3' });
		assert.equal(actions.calls.length, 0);
		// validator maps refused → Skipped
		assert.notEqual(result.status, 'Passed');
		assert.match(result.reason ?? '', /Unknown key "meta-shift-3"/);
	});
});

// ------------------------------------------------------ noNavigation

describe('noNavigation (domain-owned, SAF-INT-0850)', () => {
	test('0850a navigation despite noNavigation=true flips Passed → Failed with URLs', async () => {
		// facade answers the post-action overview with a DIFFERENT url
		const facade = {
			evaluate: async () => {
				calls += 1;
				// First overview = start url, later overviews = navigated url
				return { ok: true, url: calls <= 1 ? 'https://app.test/page' : 'https://app.test/elsewhere', readyState: 'complete' };
			},
		};
		let calls = 0;
		const svc = createSafariInteractionDomains({
			locator: { resolve: async () => ({ ok: true, status: 'resolved', element: element(), strategy: 'id', tried: [] }) },
			actions: fakeActions(),
			wait: fakeWait(),
			validator: fakeValidator(), // returns Passed
			facade,
			manager: fakeManager(),
			config: CONFIG,
			logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'login-button' }, expected: { noNavigation: true } });
		assert.equal(result.status, 'Failed');
		assert.match(result.reason, /expected to stay on/);
		assert.match(result.reason, /https:\/\/app\.test\/elsewhere/);
	});

	test('0850b staying on the page satisfies noNavigation', async () => {
		const svc = domains({ table: BASE_TABLE });
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'login-button' }, expected: { noNavigation: true } });
		assert.equal(result.status, 'Passed');
	});
});

// ------------------------------------------------------------- diff

describe('diff integration (SAF-INT-0851)', () => {
	test('0851a diff service wraps the action; counts land on the step record', async () => {
		const diff = {
			aroundAction: async (action) => {
				const actionResult = await action();
				return { status: 'diffed', actionResult, diffId: 'interaction-diff-1', counts: { total: 3, added: 1, removed: 1, modified: 1, moved: 0 } };
			},
		};
		const svc = domains({ table: BASE_TABLE, diff });
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'login-button' } });
		assert.equal(result.diff.diffId, 'interaction-diff-1');
		assert.deepEqual(result.diff.counts, { total: 3, added: 1, removed: 1, modified: 1, moved: 0 });
	});
});

// ------------------------------------------- form validation messages

describe('formValidationMessages (SAF-INT-0852)', () => {
	test('0852a reads native validity/validationMessage/checkValidity per control', async () => {
		const table = {
			__validation: {
				ok: true,
				controls: [
					{ tagName: 'input', id: 'email', name: 'email', type: 'email', checkValidity: false, validity: { valid: false, valueMissing: false, typeMismatch: true }, validationMessage: 'Enter a valid email.', required: true, readOnly: false, disabled: false, value: 'not-an-email' },
					{ tagName: 'input', id: 'pw', name: 'pw', type: 'password', checkValidity: true, validity: { valid: true }, validationMessage: '', value: null },
				],
			},
		};
		const svc = domains({ table });
		const result = await svc.run({ type: 'form-validation-messages', formSelector: 'form' });
		assert.equal(result.status, 'Passed');
		assert.equal(result.evidence.controls.length, 2);
		assert.equal(result.evidence.controls[0].validationMessage, 'Enter a valid email.');
		assert.equal(result.evidence.controls[0].validity.typeMismatch, true);
		// password value masked to null
		assert.equal(result.evidence.controls[1].value, null);
	});

	test('0852b probe failure → Error, honest reason (never fabricated controls)', async () => {
		const facade = { evaluate: async () => { throw new Error('evaluate died'); } };
		const svc = createSafariInteractionDomains({
			locator: { resolve: async () => ({}) }, actions: fakeActions(), wait: fakeWait(), validator: fakeValidator(),
			facade, manager: fakeManager(), config: CONFIG, logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({ type: 'form-validation-messages' });
		assert.equal(result.status, 'Error');
		assert.match(result.reason, /Form validation read failed/);
	});
});

// ---------------------------------------------------------- wait/scroll

describe('wait + scroll (SAF-INT-0853)', () => {
	test('0853a step wait condition is applied after the action', async () => {
		const waitCalls = [];
		const wait = { waitFor: async (condition, params) => { waitCalls.push([condition, params]); return { ok: true, status: 'met', elapsedMs: 12 }; } };
		const svc = domains({ table: BASE_TABLE, wait });
		const result = await svc.run({ type: 'button', locator: { strategy: 'id', value: 'login-button' }, wait: 'element-visible', waitParams: { selector: '#panel' } });
		assert.equal(waitCalls.length, 1);
		assert.equal(waitCalls[0][0], 'element-visible');
		assert.equal(result.waitResult.status, 'met');
		assert.equal(result.waitResult.elapsedMs, 12);
	});

	test('0853b scroll-window runs without a locator (locator-less step)', async () => {
		const actions = fakeActions();
		const svc = domains({ actions });
		const result = await svc.run({ type: 'scroll-window', top: 500, left: 0 });
		assert.equal(actions.calls.length, 1);
		assert.equal(actions.calls[0][0], 'scrollWindow');
		assert.deepEqual(actions.calls[0][1], { top: 500, left: 0 });
	});

	test('0853c select/checkbox/radio/hover/focus dispatch to the right action', async () => {
		const table = {
			'cssSelector|select#size': { count: 1, matches: [element({ tagName: 'SELECT', id: 'size' })] },
			'id|tos': { count: 1, matches: [element({ tagName: 'INPUT', id: 'tos', type: 'checkbox' })] },
			'cssSelector|input[name=plan]': { count: 1, matches: [element({ tagName: 'INPUT', name: 'plan', type: 'radio' })] },
			'id|card': { count: 1, matches: [element({ tagName: 'DIV', id: 'card' })] },
		};
		const actions = fakeActions();
		const svc = domains({ table, actions });
		await svc.run({ type: 'select', locator: { strategy: 'cssSelector', value: 'select#size' }, value: 'large' });
		await svc.run({ type: 'checkbox', locator: { strategy: 'id', value: 'tos' } });
		await svc.run({ type: 'radio', locator: { strategy: 'cssSelector', value: 'input[name=plan]' } });
		await svc.run({ type: 'hover', locator: { strategy: 'id', value: 'card' } });
		await svc.run({ type: 'focus', locator: { strategy: 'id', value: 'card' } });
		const kinds = actions.calls.map(c => c[0]);
		assert.deepEqual(kinds, ['selectOption', 'click', 'click', 'hover', 'focus']);
		assert.deepEqual(actions.calls[0][1].value, 'large');
	});

	test('0853d submit-form uses the click-submit kind (duplicate-submission territory)', async () => {
		const actions = fakeActions();
		const table = { 'cssSelector|button[type=submit]': { count: 1, matches: [element({ id: 'send', type: 'submit' })] } };
		const svc = domains({ table, actions });
		const result = await svc.run({ type: 'submit-form', locator: { strategy: 'cssSelector', value: 'button[type=submit]' }, label: 'Send' });
		assert.equal(actions.calls.length, 1);
		assert.equal(actions.calls[0][1].kind, 'click-submit');
		assert.equal(result.actionStatus, 'dispatched');
	});
});
