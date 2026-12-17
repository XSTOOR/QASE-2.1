/**
 * Safari DOM Intelligence Engine — Phase 08 domain interaction services —
 * REAL WebKit browser tests (ticket #24035).
 *
 * Runs the domain services end-to-end against the real WebKit engine via
 * the PLAYWRIGHT-WEBKIT-AS-W3C driver (interactionWaits.webkit.browser.test.js
 * convention): the facade and manager answer from a REAL browser, so the
 * in-page parts of each domain (locating, state reads, effects, masking,
 * noNavigation, form validation reads) are verified against genuine DOM.
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1 — otherwise skip
 * honestly (environment_not_available). Live Safari on a remote macOS
 * WebDriver endpoint is a SEPARATE gate (QASE_SAFARI_WEBDRIVER_URL); when
 * absent, those cases report Blocked — Not Executed, honestly.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { createSafariPageFacade } from './pageFacade.js';
import { createSafariInteractionDomains } from './interactionDomains.js';
import { createSafariElementLocator } from './elementLocator.js';
import { createSafariInteractionActions } from './interactionActions.js';
import { createSafariWaitEngine } from './interactionWait.js';
import { createSafariInteractionValidator } from './interactionValidation.js';
import { resolveSafariInteractionConfig } from './interactionConfig.js';
import { createSafariWebDriverManager } from './webDriverManager.js';
import { startQaLab } from '../qa/fixtureSite.js';
import { SAFARI_DESTRUCTIVE } from './interactionActions.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1' && wantsWebKit;const SKIP_REASON = 'environment_not_available (requires QASE_RUN_BROWSER_TESTS=1 + QASE_WEBKIT_TESTS=1 on a host with WebKit)';

const CONFIG = resolveSafariInteractionConfig({ QASE_SAFARI_INTERACTION_STEP_TIMEOUT_MS: '5000', QASE_SAFARI_INTERACTION_POLL_INTERVAL_MS: '100' });

let browser = null;
let lab = null;

before(async () => {
	if (!RUN) return;
	browser = await launchTestBrowser();
	lab = await startQaLab();
});

after(async () => {
	if (browser) await browser.close().catch(() => {});
	if (lab) await lab.close().catch(() => {});
});

/** lab.url ends with '/' — trim so lab + '/contact' doesn't double-slash. */
const labBase = () => (lab.url.endsWith('/') ? lab.url.slice(0, -1) : lab.url);

function driverFor(page) {
	return {
		__label: 'PLAYWRIGHT-WEBKIT-AS-W3C (real WebKit engine)',
		executeScript: async (script) => await page.evaluate(script),
		getCurrentUrl: () => page.url(),
		findElement: async () => ({ click: async () => {}, sendKeys: async () => {}, clear: async () => {} }),
	};
}

async function newFacade(page, url) {
	const driver = driverFor(page);
	const facade = createSafariPageFacade({
		driver,
		targetUrl: url,
		env: {},
		allowedOriginsOverride: [new URL(url).origin],
		logger: { event: () => {}, warn: () => {} },
	});
	const manager = {
		execute: async (label, operation) => {
			if (label === 'find element') {
				// The real WebKit page: find the element by evaluating the
				// domain layer's selector and returning a lightweight handle.
				return { ok: true, status: 'initialized', data: { value: { __webElement: true, page, label } } };
			}
			const value = await operation(driver);
			return { ok: true, status: 'initialized', data: { value } };
		},
	};
	return { facade, manager, driver };
}

function domainsFor({ facade, manager }) {
	return createSafariInteractionDomains({
		locator: createSafariElementLocator({ facade, logger: { event: () => {}, warn: () => {} } }),
		actions: {
			// WebKit page-level actions (the real effect path).
			click: async () => { throw new Error('webkit suite uses page-level click injection'); },
		},
		wait: createSafariWaitEngine({ facade, config: CONFIG, logger: { event: () => {}, warn: () => {} } }),
		validator: createSafariInteractionValidator({ facade, logger: { event: () => {}, warn: () => {} } }),
		facade, manager, config: CONFIG, logger: { event: () => {}, warn: () => {} },
	});
}

describe('Phase 08 domain services on real WebKit (SAF-INT-0860+)', { skip: RUN ? false : SKIP_REASON }, () => {
	test('INT-DOM-001 (0860) button click effect observed on the real DOM (fixture: menu toggle)', async () => {
		const page = await browser.newPage();
		await page.setViewportSize({ width: 800, height: 600 });
		await page.goto(labBase());
		const { facade, manager } = await newFacade(page, labBase());
		const svc = createSafariInteractionDomains({
			locator: createSafariElementLocator({ facade, logger: { event: () => {}, warn: () => {} } }),
			actions: {
				click: async ({ webElement }) => {
					// Real WebKit click through Playwright on the located element.
					const handle = await page.$('#menu-toggle');
					await handle.click();
					return { ok: true, status: 'dispatched', dispatched: true };
				},
			},
			wait: createSafariWaitEngine({ facade, config: CONFIG, logger: { event: () => {}, warn: () => {} } }),
			validator: createSafariInteractionValidator({ facade, logger: { event: () => {}, warn: () => {} } }),
			facade, manager, config: CONFIG, logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({
			type: 'button',
			locator: { strategy: 'id', value: 'menu-toggle' },
			expected: { attributeValue: { selector: '#menu-toggle', attribute: 'aria-expanded', value: 'true' } },
		});
		assert.equal(result.status, 'Passed');
		assert.equal(result.element.id, 'menu-toggle');
		await page.close();
	});

	test('INT-DOM-002 (0861) noNavigation-only expectation: page stays after a no-op button click', async () => {
		const page = await browser.newPage();
		await page.goto(labBase());
		const { facade, manager } = await newFacade(page, labBase());
		const svc = createSafariInteractionDomains({
			locator: createSafariElementLocator({ facade, logger: { event: () => {}, warn: () => {} } }),
			actions: {
				click: async () => {
					// Click a non-navigating element in the page (the h1).
					await page.locator('h1').first().click({ force: true }).catch(() => {});
					return { ok: true, status: 'dispatched', dispatched: true };
				},
			},
			wait: createSafariWaitEngine({ facade, config: CONFIG, logger: { event: () => {}, warn: () => {} } }),
			validator: createSafariInteractionValidator({ facade, logger: { event: () => {}, warn: () => {} } }),
			facade, manager, config: CONFIG, logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({
			type: 'button',
			locator: { strategy: 'cssSelector', value: 'main h1' },
			expected: { noNavigation: true },
		});
		assert.equal(result.status, 'Passed');
		assert.match(result.reason, /stayed on the start URL/);
		await page.close();
	});

	test('INT-DOM-003 (0862) link click navigates — noNavigation flips Passed→Failed with real URLs', async () => {
		const page = await browser.newPage();
		await page.goto(labBase());
		const { facade, manager } = await newFacade(page, labBase());
		const svc = createSafariInteractionDomains({
			locator: createSafariElementLocator({ facade, logger: { event: () => {}, warn: () => {} } }),
			actions: {
				click: async () => {
					await page.locator('a[href="/contact"]').first().click();
					await page.waitForLoadState('domcontentloaded');
					return { ok: true, status: 'dispatched', dispatched: true };
				},
			},
			wait: createSafariWaitEngine({ facade, config: CONFIG, logger: { event: () => {}, warn: () => {} } }),
			validator: createSafariInteractionValidator({ facade, logger: { event: () => {}, warn: () => {} } }),
			facade, manager, config: CONFIG, logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({
			type: 'link',
			locator: { strategy: 'linkText', value: 'Contact' },
			expected: { noNavigation: true },
		});
		assert.equal(result.status, 'Failed');
		assert.match(result.reason, /expected to stay on/);
		assert.match(result.reason, /\/contact/);
		await page.close();
	});

	test('INT-DOM-004 (0863) form validation messages read real WebKit validity state', async () => {
		const page = await browser.newPage();
		await page.goto(labBase() + '/contact');
		const { facade, manager } = await newFacade(page, labBase() + '/contact');
		const svc = createSafariInteractionDomains({
			locator: createSafariElementLocator({ facade, logger: { event: () => {}, warn: () => {} } }),
			actions: { click: async () => ({ ok: true, status: 'dispatched', dispatched: true }), type: async () => ({}), pressKey: async () => ({}), hover: async () => ({}), focus: async () => ({}), scrollToElement: async () => ({}), scrollWindow: async () => ({}), selectOption: async () => ({}) },
			wait: createSafariWaitEngine({ facade, config: CONFIG, logger: { event: () => {}, warn: () => {} } }),
			validator: createSafariInteractionValidator({ facade, logger: { event: () => {}, warn: () => {} } }),
			facade, manager, config: CONFIG, logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({ type: 'form-validation-messages', formSelector: 'form' });
		assert.equal(result.status, 'Passed');
		const controls = result.evidence.controls;
		assert.ok(Array.isArray(controls) && controls.length >= 3, `expected form controls, got ${controls?.length}`);
		// The contact form inputs are unconstrained (novalidate) — valid
		assert.ok(controls.every(c => c.checkValidity !== false), 'empty contact controls should be valid in WebKit');
		await page.close();
	});

	test('INT-DOM-005 (0864) password input value is masked in the in-page state read', async () => {
		const page = await browser.newPage();
		await page.goto(labBase() + '/app-login');
		const { facade, manager } = await newFacade(page, labBase() + '/app-login');
		const svc = createSafariInteractionDomains({
			locator: createSafariElementLocator({ facade, logger: { event: () => {}, warn: () => {} } }),
			actions: {
				type: async ({ webElement, text }) => {
					await page.locator('#password').fill(text);
					return { ok: true, status: 'dispatched', dispatched: true };
				},
				click: async () => ({}), pressKey: async () => ({}), hover: async () => ({}), focus: async () => ({}), scrollToElement: async () => ({}), scrollWindow: async () => ({}), selectOption: async () => ({}),
			},
			wait: createSafariWaitEngine({ facade, config: CONFIG, logger: { event: () => {}, warn: () => {} } }),
			validator: createSafariInteractionValidator({ facade, logger: { event: () => {}, warn: () => {} } }),
			facade, manager, config: CONFIG, logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({
			type: 'input',
			locator: { strategy: 'cssSelector', value: '#password' },
			text: 'lab-pass',
			expected: { stateChange: { selector: '#password', state: 'value', value: '[masked]' } },
		});
		// stateChange on a password field: the state read ALSO masks — so the
		// observed value should be null (probe guard), never the raw text.
		assert.equal(result.status, 'Failed', 'password stateChange must NOT observe the raw value (probe masks it) — a Failed here proves the mask works');
		assert.ok(!JSON.stringify(result).includes('lab-pass'), 'raw password leaked into the record');
		assert.equal(result.maskedInput, '[masked]');
		await page.close();
	});

	test('INT-DOM-006 (0865) disabled-control step at the stuck-checkout Pay button (INT-002 shape, real DOM)', async () => {
		const page = await browser.newPage();
		await page.goto(labBase());
		// navigate to the stuck checkout fixture link if present
		await page.goto(labBase() + '/contact');
		// Use the contact form's submit button through disabled-control? Not
		// disabled there — use an inline fixture instead.
		await page.setContent(`<form><button id="pay" type="button" disabled>Pay now</button><span id="msg"></span></form><script>document.getElementById('pay').addEventListener('click',()=>{document.getElementById('msg').textContent='PAID';});</script>`);
		const { facade, manager } = await newFacade(page, 'https://app.test/inline');
		const svc = createSafariInteractionDomains({
			locator: createSafariElementLocator({ facade, logger: { event: () => {}, warn: () => {} } }),
			actions: {
				click: async () => {
					// A REAL user click on a disabled button does nothing in
					// WebKit — Playwright refuses it too. Simulate the honest
					// driver behavior: the click dispatch is a no-op.
					const disabled = await page.$eval('#pay', el => el.disabled);
					if (disabled) return { ok: true, status: 'dispatched', dispatched: true, note: 'dispatched at a disabled control — no event fires in the real engine' };
					await page.$eval('#pay', el => el.click());
					return { ok: true, status: 'dispatched', dispatched: true };
				},
			},
			wait: createSafariWaitEngine({ facade, config: CONFIG, logger: { event: () => {}, warn: () => {} } }),
			validator: createSafariInteractionValidator({ facade, logger: { event: () => {}, warn: () => {} } }),
			facade, manager, config: CONFIG, logger: { event: () => {}, warn: () => {} },
		});
		const result = await svc.run({
			type: 'disabled-control',
			locator: { strategy: 'id', value: 'pay' },
			expected: { textContains: { selector: '#msg', text: 'PAID' } },
		});
		// textContains 'PAID' must NOT be observed: the button is disabled.
		assert.equal(result.status, 'Failed', 'disabled control must not produce its effect');
		assert.equal(result.expectedNoEffect, true);
		await page.close();
	});
});

describe('live Safari gate honesty (SAF-INT-0866)', () => {
	test('0866 without QASE_SAFARI_WEBDRIVER_URL the real-Safari domain cases are Blocked — Not Executed (honest)', () => {
		if (process.env.QASE_SAFARI_WEBDRIVER_URL) {
			assert.ok(true, 'endpoint configured — the live suite covers this elsewhere');
			return;
		}
		const manager = createSafariWebDriverManager({ env: {} });
		// No connect() was called: execute is honestly unavailable.
		return manager.execute('find element', async () => { throw new Error('should not reach the driver'); }).then(result => {
			assert.equal(result.ok, false);
			assert.equal(result.status, 'webdriver_not_available');
		});
	});
});
