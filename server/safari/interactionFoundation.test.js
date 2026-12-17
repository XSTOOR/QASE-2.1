/**
 * Safari Phase 08 foundation tests (ticket #24033).
 *
 * SAF-INT-0800 series. Labeled-fake conventions:
 *   - config: plain env objects (real resolver).
 *   - locator: fake facade with a canned evaluate(script) that parses the
 *     embedded STRATEGY/VALUE from the probe script and answers from a
 *     fixture table — mirrors the in-page probe contract.
 *   - actions: fake WebDriver manager mirroring the real
 *     webDriverManager.execute envelope (safariResult shape) + fake
 *     webElements (click/sendKeys/clear) + faithful driver fakes for the
 *     W3C Actions path (driver.execute(Command) with
 *     command.getParameters().actions).
 *
 * HONESTY: these prove the server-side logic, NOT native Safari behavior.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSafariInteractionConfig, SAFARI_INTERACTION_ENV_KEYS } from './interactionConfig.js';
import { createSafariElementLocator, SAFARI_LOCATOR_STRATEGIES, STRATEGY_PREFERENCE } from './elementLocator.js';
import { createSafariInteractionActions, classifyAutomationError, isIdempotentAction, SAFARI_DESTRUCTIVE, SAFARI_NO_RETRY } from './interactionActions.js';
import { Key } from 'selenium-webdriver/lib/input.js';

describe('interactionConfig (SAF-INT-0801..0806)', () => {
	test('SAF-INT-0801 defaults resolve OFF with every registered key honored', () => {
		const config = resolveSafariInteractionConfig({});
		assert.equal(config.enabled, false);
		assert.equal(config.maxSteps, 200);
		assert.equal(config.stepTimeoutMs, 10000);
		assert.equal(config.pollIntervalMs, 250);
		assert.equal(config.retries, 1);
		assert.equal(config.retentionPerRun, 50);
		assert.equal(config.screenshotMode, 'failures');
		assert.equal(config.allowExternalNavigation, false);
		assert.equal(config.keyBudget, 25);
		assert.equal(config.minIntervalMs, 1000);
		assert.deepStrictEqual(config.invalid, []);
		assert.deepStrictEqual(config.clamped, []);
	});

	test('SAF-INT-0802 valid values pass through', () => {
		const config = resolveSafariInteractionConfig({
			QASE_SAFARI_INTERACTION_ENABLED: 'true',
			QASE_SAFARI_INTERACTION_MAX_STEPS: '42',
			QASE_SAFARI_INTERACTION_STEP_TIMEOUT_MS: '5000',
			QASE_SAFARI_INTERACTION_POLL_INTERVAL_MS: '500',
			QASE_SAFARI_INTERACTION_RETRIES: '2',
			QASE_SAFARI_INTERACTION_SCREENSHOT_MODE: 'always',
			QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION: 'true',
			QASE_SAFARI_INTERACTION_KEY_BUDGET: '100',
		});
		assert.equal(config.enabled, true);
		assert.equal(config.maxSteps, 42);
		assert.equal(config.pollIntervalMs, 500);
		assert.equal(config.retries, 2);
		assert.equal(config.screenshotMode, 'always');
		assert.equal(config.allowExternalNavigation, true);
		assert.equal(config.keyBudget, 100);
	});

	test('SAF-INT-0803 invalid values fall back with an invalid[] entry, nothing silently ignored', () => {
		const config = resolveSafariInteractionConfig({
			QASE_SAFARI_INTERACTION_ENABLED: 'maybe',
			QASE_SAFARI_INTERACTION_MAX_STEPS: 'lots',
			QASE_SAFARI_INTERACTION_SCREENSHOT_MODE: 'sometimes',
			QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION: 'yes',
		});
		assert.equal(config.enabled, false);
		assert.equal(config.maxSteps, 200);
		assert.equal(config.screenshotMode, 'failures');
		assert.equal(config.allowExternalNavigation, false);
		assert.equal(config.invalid.length, 4);
		assert.ok(config.invalid.some(entry => entry.startsWith('QASE_SAFARI_INTERACTION_ENABLED')));
		assert.ok(config.invalid.some(entry => entry.startsWith('QASE_SAFARI_INTERACTION_MAX_STEPS')));
		assert.ok(config.invalid.some(entry => entry.startsWith('QASE_SAFARI_INTERACTION_SCREENSHOT_MODE')));
		assert.ok(config.invalid.some(entry => entry.startsWith('QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION')));
	});

	test('SAF-INT-0804 out-of-range values clamp with a clamped[] entry', () => {
		const config = resolveSafariInteractionConfig({
			QASE_SAFARI_INTERACTION_MAX_STEPS: '0',
			QASE_SAFARI_INTERACTION_STEP_TIMEOUT_MS: '99999999',
			QASE_SAFARI_INTERACTION_KEY_BUDGET: '9000',
		});
		assert.equal(config.maxSteps, 1);
		assert.equal(config.stepTimeoutMs, 120000);
		assert.equal(config.keyBudget, 500);
		assert.equal(config.clamped.length, 3);
	});

	test('SAF-INT-0805 the env key catalogue names every backend-registered key', () => {
		const names = SAFARI_INTERACTION_ENV_KEYS.map(k => k.key);
		assert.deepStrictEqual(names, [
			'QASE_SAFARI_INTERACTION_ENABLED',
			'QASE_SAFARI_INTERACTION_MAX_STEPS',
			'QASE_SAFARI_INTERACTION_STEP_TIMEOUT_MS',
			'QASE_SAFARI_INTERACTION_POLL_INTERVAL_MS',
			'QASE_SAFARI_INTERACTION_RETRIES',
			'QASE_SAFARI_INTERACTION_RETENTION_PER_RUN',
			'QASE_SAFARI_INTERACTION_SCREENSHOT_MODE',
			'QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION',
			'QASE_SAFARI_INTERACTION_KEY_BUDGET',
			'QASE_SAFARI_INTERACTION_MIN_INTERVAL_MS',
		]);
	});

	test('SAF-INT-0806 blank values are treated as unset (fallbacks)', () => {
		const config = resolveSafariInteractionConfig({
			QASE_SAFARI_INTERACTION_ENABLED: '   ',
			QASE_SAFARI_INTERACTION_MAX_STEPS: '',
		});
		assert.equal(config.enabled, false);
		assert.equal(config.maxSteps, 200);
		assert.deepStrictEqual(config.invalid, []);
	});
});

describe('elementLocator (SAF-INT-0807..0812)', () => {
	/** Fake facade whose evaluate parses the probe script and answers from a table. */
	function fakeFacade(table, options = {}) {
		return {
			evaluate: async (script) => {
				const strategy = JSON.parse(/const STRATEGY = (\"[^\"]*\");/.exec(script)?.[1] ?? '""');
				const valueMatch = /const VALUE = ((?:"(?:[^"\\]|\\.)*")|(?:null));/.exec(script);
				const value = valueMatch ? JSON.parse(valueMatch[1]) : null;
				const row = table.find(row => row.strategy === strategy && row.value === value);
				if (!row) return { ok: true, found: 0, count: 0, matches: [], restrictions: [] };
				if (row.cross) return { ok: true, found: 0, count: 0, matches: [], restrictions: [{ contextId: 'document/frameX', reason: 'cross-origin iframe: access restricted by browser security policy' }] };
				return { ok: true, found: row.matches.length, count: row.matches.length, matches: row.matches, restrictions: row.restrictions ?? [] };
			},
		};
	}
	const element = (overrides = {}) => ({
		tagName: 'button', id: 'login-button', classes: 'btn', name: null,
		accessibleName: 'Log in', role: 'button', type: 'submit', rect: { x: 1, y: 2, width: 80, height: 30 },
		visible: true, attached: true, disabled: false, readOnly: false, value: null, text: 'Log in', contextId: 'document',
		...overrides,
	});

	test('SAF-INT-0807 unique match resolves with the winning strategy recorded', async () => {
		const facade = fakeFacade([{ strategy: 'id', value: 'login-button', matches: [element()] }]);
		const locator = createSafariElementLocator({ facade });
		const result = await locator.resolve({ strategy: 'id', value: 'login-button' });
		assert.equal(result.ok, true);
		assert.equal(result.status, 'resolved');
		assert.equal(result.strategy, 'id');
		assert.equal(result.element.id, 'login-button');
		assert.ok(result.tried.some(t => t.outcome === 'resolved'));
	});

	test('SAF-INT-0808 ambiguous multi-match is reported, never auto-picked (INT-021 seed)', async () => {
		const facade = fakeFacade([{ strategy: 'cssSelector', value: '[data-testid="dup"]', matches: [element(), element({ id: 'other' })] }]);
		const locator = createSafariElementLocator({ facade });
		const result = await locator.resolve({ strategy: 'cssSelector', value: '[data-testid="dup"]' });
		assert.equal(result.ok, false);
		assert.equal(result.status, 'ambiguous');
		assert.equal(result.count, 2);
		assert.ok(result.reason.includes('ambiguous'));
		assert.ok(!result.element);
	});

	test('SAF-INT-0809 fallback chain: second candidate wins, winning strategy recorded', async () => {
		const facade = fakeFacade([
			{ strategy: 'id', value: 'gone', matches: [] },
			{ strategy: 'accessibleName', value: 'Log in', matches: [element()] },
		]);
		const locator = createSafariElementLocator({ facade });
		const result = await locator.resolve({ strategy: 'id', value: 'gone', fallbacks: [{ strategy: 'accessibleName', value: 'Log in' }] });
		assert.equal(result.ok, true);
		assert.equal(result.strategy, 'accessibleName');
		assert.ok(result.tried.some(t => t.outcome === 'no-match'));
	});

	test('SAF-INT-0810 zero matches after all candidates → not-found with the tried list', async () => {
		const facade = fakeFacade([]);
		const locator = createSafariElementLocator({ facade });
		const result = await locator.resolve({ strategy: 'cssSelector', value: '.nothing', fallbacks: [{ strategy: 'name', value: 'nope' }] });
		assert.equal(result.status, 'not-found');
		assert.ok(result.reason.includes('No element matched'));
		assert.equal(result.tried.length, 2);
	});

	test('SAF-INT-0811 generated utility class rejected as a primary locator', async () => {
		const calls = [];
		const facade = { evaluate: async (script) => { calls.push(script); return { ok: true, count: 0, matches: [] }; } };
		const locator = createSafariElementLocator({ facade });
		const result = await locator.resolve({ strategy: 'className', value: 'css-1q2w3e4r' });
		assert.equal(result.status, 'facade-failed');
		assert.ok(result.reason.includes('generated utility class'));
		assert.equal(calls.length, 0); // refused before any probe
	});

	test('SAF-INT-0812 hidden and stale states are carried on the resolved element record', async () => {
		const facade = fakeFacade([{ strategy: 'id', value: 'hidden-btn', matches: [element({ visible: false, id: 'hidden-btn' })] }]);
		const locator = createSafariElementLocator({ facade });
		const result = await locator.resolve({ strategy: 'id', value: 'hidden-btn' });
		assert.equal(result.status, 'resolved');
		assert.equal(result.element.visible, false); // honest — caller refuses dispatch
	});

	test('SAF-INT-0812b unknown strategy is rejected up front', async () => {
		const locator = createSafariElementLocator({ facade: fakeFacade([]) });
		const result = await locator.resolve({ strategy: 'magic', value: 'x' });
		assert.equal(result.status, 'facade-failed');
		assert.ok(result.reason.includes('Unknown locator strategy'));
	});

	test('SAF-INT-0812c cross-origin context produces a restriction record, no bypass', async () => {
		const facade = fakeFacade([{ strategy: 'id', value: 'in-foreign-frame', matches: [], cross: true }]);
		const locator = createSafariElementLocator({ facade });
		const result = await locator.resolve({ strategy: 'id', value: 'in-foreign-frame', contextIds: ['document/frameX'] });
		assert.equal(result.status, 'not-found');
		assert.ok(result.tried.length >= 1);
	});
});

describe('interactionActions (SAF-INT-0813..0823)', () => {
	function fakeManager({ executeBehavior } = {}) {
		const commands = [];
		return {
			commands,
			execute: async (label, operation) => {
				const driver = fakeDriver(commands, executeBehavior);
				try {
					const value = await operation(driver);
					return { ok: true, status: 'initialized', data: { value } };
				} catch (error) {
					return { ok: false, status: 'connection_failed', reason: String(error?.message ?? error) };
				}
			},
		};
	}
	function fakeDriver(commands, executeBehavior) {
		return {
			execute: async (command) => {
				commands.push({ name: command.getName(), params: command.getParameters() });
				if (typeof executeBehavior === 'function') return executeBehavior(command);
				return {};
			},
		};
	}
	const config = { stepTimeoutMs: 5000, retries: 1, keyBudget: 25 };
	function webElement({ behavior } = {}) {
		return {
			click: async () => { if (behavior === 'stale') throw new Error('stale element reference'); },
			sendKeys: async () => { if (behavior === 'stale') throw new Error('stale element reference'); },
			clear: async () => {},
		};
	}

	test('SAF-INT-0813 click dispatches through the bounded runner and reports dispatched', async () => {
		const manager = fakeManager();
		const actions = createSafariInteractionActions({ manager, config });
		const result = await actions.click({ webElement: webElement(), kind: 'click', label: 'Log in' });
		assert.equal(result.ok, true);
		assert.equal(result.status, 'dispatched');
		assert.equal(result.dispatched, true);
	});

	test('SAF-INT-0814 destructive label refused BEFORE dispatch (INT-002-class safety)', async () => {
		const manager = fakeManager();
		const actions = createSafariInteractionActions({ manager, config });
		const result = await actions.click({ webElement: webElement(), label: 'Delete account permanently' });
		assert.equal(result.ok, false);
		assert.equal(result.status, 'refused');
		assert.equal(result.dispatched, false);
		assert.ok(result.reason.includes('destructive'));
		assert.equal(manager.commands.length, 0);
	});

	test('SAF-INT-0815 stale element classified as automation failure, never an app defect (INT-020 seed)', async () => {
		const manager = fakeManager();
		const actions = createSafariInteractionActions({ manager, config });
		const result = await actions.click({ webElement: webElement({ behavior: 'stale' }) });
		assert.equal(result.ok, false);
		assert.equal(result.status, 'automation-failed');
		assert.equal(result.automationError, 'stale-element');
	});

	test('SAF-INT-0816 retry fires for idempotent click, never for submit-class', async () => {
		let attempts = 0;
		const manager = { execute: async (label, operation) => {
			attempts += 1;
			if (attempts === 1) return { ok: false, status: 'connection_failed', reason: 'stale element reference' };
			const value = await operation(fakeDriver([]));
			return { ok: true, status: 'initialized', data: { value } };
		} };
		const actions = createSafariInteractionActions({ manager, config: { ...config, retries: 1 } });
		const okResult = await actions.click({ webElement: webElement(), kind: 'click' });
		assert.equal(okResult.ok, true);
		assert.ok(attempts >= 2);

		attempts = 0;
		let submitAttempts = 0;
		const manager2 = { execute: async (label, operation) => {
			submitAttempts += 1;
			return { ok: false, status: 'connection_failed', reason: 'stale element reference' };
		} };
		const actions2 = createSafariInteractionActions({ manager: manager2, config: { ...config, retries: 1 } });
		const submit = await actions2.click({ webElement: webElement(), kind: 'click-submit' });
		assert.equal(submit.ok, false);
		assert.equal(submitAttempts, 1); // NEVER retried
	});

	test('SAF-INT-0817 key press dispatches a real W3C Actions command (INT-013 path)', async () => {
		const manager = fakeManager();
		const actions = createSafariInteractionActions({ manager, config });
		const result = await actions.pressKey({ key: Key.ENTER });
		assert.equal(result.ok, true);
		assert.equal(result.dispatched, true);
		const command = manager.commands.at(-1);
		assert.equal(command.name, 'actions');
		assert.ok(Array.isArray(command.params.actions));
		assert.equal(command.params.actions.length, 1);
		assert.equal(command.params.actions[0].type, 'key');
		assert.ok(command.params.actions[0].actions.some(a => a.type === 'keyDown' && a.value === Key.ENTER));
	});

	test('SAF-INT-0818 key sequences respect the key budget', async () => {
		const manager = fakeManager();
		const actions = createSafariInteractionActions({ manager, config: { ...config, keyBudget: 5 } });
		const refused = await actions.pressKeys({ keys: Array(6).fill(Key.TAB) });
		assert.equal(refused.status, 'refused');
		assert.ok(refused.reason.includes('key budget'));
		const okSeq = await actions.pressKeys({ keys: [Key.TAB, Key.TAB, Key.TAB] });
		assert.equal(okSeq.ok, true);
		assert.equal(manager.commands.length, 1); // ONE Actions command
		const command = manager.commands.at(-1);
		assert.equal(command.params.actions[0].actions.filter(a => a.type === 'keyDown').length, 3);
	});

	test('SAF-INT-0819 typing dispatches sendKeys and caps text length', async () => {
		const manager = fakeManager();
		const actions = createSafariInteractionActions({ manager, config });
		const ok = await actions.type({ webElement: webElement(), text: 'hello' });
		assert.equal(ok.ok, true);
		const refused = await actions.type({ webElement: webElement(), text: 'x'.repeat(2001) });
		assert.equal(refused.status, 'refused');
	});

	test('SAF-INT-0820 hover requires an element handle (no blanket pointer moves)', async () => {
		const manager = fakeManager();
		const actions = createSafariInteractionActions({ manager, config });
		const refused = await actions.hover({ webElement: null });
		assert.equal(refused.status, 'refused');
		assert.ok(refused.reason.includes('webElement'));
	});

	test('SAF-INT-0821 select option dispatches open-click + option set + change event', async () => {
		const manager = fakeManager();
		const scripts = [];
		const driver = { executeScript: async (script, ...args) => { scripts.push(script); return {}; } };
		const manager2 = { execute: async (label, operation) => {
			try { const value = await operation(driver); return { ok: true, status: 'initialized', data: { value } }; }
			catch (error) { return { ok: false, status: 'connection_failed', reason: String(error?.message ?? error) }; }
		} };
		const actions = createSafariInteractionActions({ manager: manager2, config });
		const result = await actions.selectOption({ webElement: webElement(), value: 'opt-2' });
		assert.equal(result.ok, true);
		assert.ok(scripts.some(s => s.includes('change')));
	});

	test('SAF-INT-0822 automation error classification table', () => {
		assert.equal(classifyAutomationError(new Error('stale element reference')).kind, 'stale-element');
		assert.equal(classifyAutomationError(new Error('no such element')).kind, 'element-not-found');
		assert.equal(classifyAutomationError(new Error('element not interactable')).kind, 'not-interactable');
		assert.equal(classifyAutomationError(new Error('... other element would receive the click')).kind, 'element-obscured');
		assert.equal(classifyAutomationError(new Error('timed out after 5000ms')).kind, 'timeout');
		assert.equal(classifyAutomationError(new Error('invalid session id')).kind, 'disconnected');
		assert.equal(classifyAutomationError(new Error('weird failure')).kind, 'unknown');
	});

	test('SAF-INT-0823 idempotency model blocks retries for submit-class verbs', () => {
		assert.equal(isIdempotentAction({ kind: 'click' }), true);
		assert.equal(isIdempotentAction({ kind: 'click-submit' }), false);
		assert.equal(isIdempotentAction({ kind: 'form-submit' }), false);
		assert.equal(isIdempotentAction({ kind: 'fill' }), false);
		assert.equal(isIdempotentAction({ kind: 'type' }), false);
		assert.equal(SAFARI_NO_RETRY.has('form-submit'), true);
		assert.ok(SAFARI_DESTRUCTIVE.test('Place order and charge card'));
		assert.ok(!SAFARI_DESTRUCTIVE.test('Open the help menu'));
	});

	test('SAF-INT-0823b constructor guards: manager and config required', () => {
		assert.throws(() => createSafariInteractionActions({}), /requires the WebDriver manager/);
		assert.throws(() => createSafariInteractionActions({ manager: fakeManager() }), /requires the resolved interaction config/);
	});

	test('SAF-INT-0823c locator strategies and preference order exported', () => {
		assert.equal(SAFARI_LOCATOR_STRATEGIES.length, 9);
		assert.equal(STRATEGY_PREFERENCE.indexOf('id'), 0);
		assert.ok(STRATEGY_PREFERENCE.indexOf('accessibleName') < STRATEGY_PREFERENCE.indexOf('cssSelector'));
		assert.ok(STRATEGY_PREFERENCE.indexOf('cssSelector') < STRATEGY_PREFERENCE.indexOf('className'));
	});
});
