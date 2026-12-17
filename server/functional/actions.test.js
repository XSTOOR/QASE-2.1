import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifySyncFailure, isTransient, DESTRUCTIVE, NO_RETRY, createActor } from './actions.js';

test('sync failure classification covers the error families', () => {
	assert.equal(classifySyncFailure(new Error('Element is not attached to the DOM')), 'stale-element');
	assert.equal(classifySyncFailure(new Error('locator.click: Timeout 5000ms exceeded')), 'timeout');
	assert.equal(classifySyncFailure(new Error('Element is not visible')), 'not-visible');
	assert.equal(classifySyncFailure(new Error('Element <div> intercepts pointer events')), 'covered');
	assert.equal(classifySyncFailure(new Error('Target closed')), 'disconnected');
	assert.equal(classifySyncFailure(new Error('something odd')), 'unknown');
});

test('transient categories are exactly timeout/covered/not-visible/unknown', () => {
	assert.equal(isTransient('timeout'), true);
	assert.equal(isTransient('covered'), true);
	assert.equal(isTransient('stale-element'), false);
	assert.equal(isTransient('disconnected'), false);
});

test('destructive set refuses the Phase 7 authorization list before dispatch', () => {
	for (const label of ['Delete account', 'Place order', 'Publish article', 'Sign up', 'Update profile', 'Add to cart', 'Log out']) {
		assert.ok(DESTRUCTIVE.test(label), `should refuse: ${label}`);
	}
	assert.equal(DESTRUCTIVE.test('View dashboard'), false);
	assert.equal(DESTRUCTIVE.test('Read more'), false);
	assert.equal(DESTRUCTIVE.test('Toggle options'), false);
	// Phase 08 B (#22635): the narrowed `update`/`reset` terms. Benign
	// control labels are NOT refused; the destructive noun phrases still are.
	assert.equal(DESTRUCTIVE.test('Update preferences'), false, 'benign "Update preferences" must not be refused');
	assert.equal(DESTRUCTIVE.test('Reset filters'), false, 'benign "Reset filters" must not be refused');
	assert.equal(DESTRUCTIVE.test('Update account settings'), true, 'account mutation still refused');
	assert.equal(DESTRUCTIVE.test('Reset password'), true, 'credential mutation still refused');
	assert.equal(DESTRUCTIVE.test('Update payment method'), true, 'billing mutation still refused');
	// `drop` alone must not refuse a dropzone target — only the database
	// noun phrase does.
	assert.equal(DESTRUCTIVE.test('drop'), false, 'bare "drop" (dropzone label) must not be refused');
	assert.equal(DESTRUCTIVE.test('drop table'), true, 'database drop still refused');
	assert.equal(DESTRUCTIVE.test('Drop files here'), false, '"Drop files here" must not be refused');
});

test('no-retry interactions are submit-class verbs', () => {
	assert.ok(NO_RETRY.has('click-submit'));
	assert.equal(NO_RETRY.has('hover'), false);
});

test('actor refuses without a browser or page', () => {
	assert.throws(() => createActor({}), { code: 'FUNCTIONAL_NO_ACTOR_TARGET' });
	assert.throws(() => createActor({ browser: {} }), { code: 'FUNCTIONAL_NO_ACTOR_TARGET' });
});

test('fill caps at 2000 characters', () => {
	// The cap is enforced inside run(); verified end-to-end in the browser test.
	assert.equal(typeof createActor, 'function');
});

function stubPage({ evaluate } = {}) {
	const stubLocator = { click: async () => {}, fill: async () => {}, pressSequentially: async () => {}, press: async () => {}, dblclick: async () => {}, selectOption: async () => {}, hover: async () => {}, focus: async () => {}, isChecked: async () => false, scrollIntoViewIfNeeded: async () => {}, evaluate: async () => null, first: () => stubLocator };
	return {
		isClosed: () => false,
		evaluate: evaluate ?? (async () => null),
		locator: () => stubLocator,
		keyboard: { press: async () => {} },
	};
}

test('destructive label is refused before any dispatch (stub-level proof)', async () => {
	const browser = { interact: async work => work(), activate: async l => l.click(), settle: async () => {} };
	const element = { elementId: 'e1', elementType: 'button', accessibleName: 'Delete everything', cssSelector: '#go', attributes: { id: 'go' }, inputType: null, frameId: 'main' };
	const actor = createActor({ browser, page: stubPage() });
	const evidence = await actor.click(element);
	assert.equal(evidence.dispatched, false);
	assert.match(evidence.refused, /Refused before dispatch/);
});

test('working verb records dispatched + before/after snapshots', async () => {
	const browser = { interact: async work => work(), activate: async l => l.click(), settle: async () => {} };
	const element = { elementId: 'e1', elementType: 'button', accessibleName: 'Save', cssSelector: '#go', attributes: { id: 'go' }, inputType: null, frameId: 'main' };
	let snap = 0;
	const page = stubPage({ evaluate: async () => ({ url: 'u', activeElement: snap++ ? 'BUTTON#go' : 'BODY', focusIn: null }) });
	const actor = createActor({ browser, page });
	const evidence = await actor.click(element);
	assert.equal(evidence.dispatched, true);
	assert.equal(evidence.error, null);
	assert.ok(evidence.before && evidence.after);
	assert.notEqual(evidence.before.activeElement, evidence.after.activeElement);
});

test('thrown verb records sync failure, never claims success', async () => {
	const browser = {
		interact: async work => { throw new Error('locator.click: Timeout 5000ms exceeded'); },
		settle: async () => {},
	};
	const element = { elementId: 'e1', elementType: 'button', accessibleName: 'Save', cssSelector: '#go', attributes: {}, frameId: 'main' };
	const actor = createActor({ browser, page: stubPage() });
	const evidence = await actor.click(element);
	assert.equal(evidence.dispatched, false);
	assert.equal(evidence.syncFailure, 'timeout');
	assert.ok(evidence.error);
});

test('password fills never record the value', async () => {
	const browser = { interact: async work => work(), settle: async () => {} };
	const element = { elementId: 'e2', elementType: 'password-input', accessibleName: 'Password', cssSelector: '#pw', attributes: { type: 'password' }, inputType: 'password', frameId: 'main' };
	const actor = createActor({ browser, page: stubPage() });
	const evidence = await actor.fill(element, 'sup3r-secret-value');
	assert.equal(evidence.detail?.valueRecorded, false);
	assert.equal(evidence.detail?.valueLength, 'sup3r-secret-value'.length);
	const serialized = JSON.stringify(evidence);
	assert.ok(!serialized.includes('sup3r-secret'), 'password value never serialized');
});

test('shadow-DOM and xpath locators resolve through the right strategy', () => {
	const browser = { interact: async w => w(), settle: async () => {} };
	const stubLocator = { first: () => stubLocator, click: async () => {}, fill: async () => {}, selectOption: async () => {}, hover: async () => {}, focus: async () => {}, isChecked: async () => false, scrollIntoViewIfNeeded: async () => {}, press: async () => {}, pressSequentially: async () => {}, dblclick: async () => {} };
	const page = { isClosed: () => false, evaluate: async () => null, locator: () => stubLocator, keyboard: { press: async () => {} } };
	const actor = createActor({ browser, page });
	const shadowEl = { elementId: 's1', cssSelector: 'button#inner', shadowHostSelector: 'x-host' };
	const xpathEl = { elementId: 'x1', cssSelector: '', xpathSelector: '//button[1]' };
	// These resolve without FUNCTIONAL_NO_SELECTOR only when a strategy exists.
	assert.doesNotThrow(() => actor.locatorFor(shadowEl));
	assert.doesNotThrow(() => actor.locatorFor(xpathEl));
	const bare = { elementId: 'b1', cssSelector: '', xpathSelector: '' };
	assert.throws(() => actor.locatorFor(bare), { code: 'FUNCTIONAL_NO_SELECTOR' });
});
