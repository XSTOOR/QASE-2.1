import { test } from 'node:test';
import assert from 'node:assert/strict';
import { navigationOracle, contentOracle, ariaStateOracle, focusOracle, errorsOracle, formValidationOracle, observeOutcome } from './oracles.js';

test('navigation oracle: same-origin URL change is same-origin, not cross', () => {
	const result = navigationOracle({ url: 'https://a.test/x' }, { url: 'https://a.test/y' });
	assert.equal(result.changed, true);
	assert.equal(result.kind, 'same-origin');
	assert.equal(navigationOracle({ url: 'https://a.test/x' }, { url: 'https://b.test/y' }).kind, 'cross-origin');
	assert.equal(navigationOracle({ url: 'https://a.test/x' }, { url: 'https://a.test/x' }).changed, false);
});

test('content oracle detects text change and normalizes whitespace', () => {
	const result = contentOracle({ text: 'Saved' }, { text: 'Saved 2' });
	assert.equal(result.changed, true);
	assert.equal(contentOracle({ text: 'Saved' }, { text: '  Saved \n' }).changed, false, 'whitespace-only is not a change');
});

test('aria state oracle reports which state flipped and how', () => {
	const result = ariaStateOracle({ aria: { expanded: false } }, { aria: { expanded: true } });
	assert.equal(result.changed, true);
	assert.deepEqual(result.changes.expanded, { from: false, to: true });
});

test('focus oracle: arrival and departure both count as changes', () => {
	const arrived = focusOracle({ activeElement: 'BODY' }, { activeElement: 'BUTTON#go' }, { elementSelector: '#go' });
	assert.equal(arrived.changed, true);
	assert.equal(arrived.direction, 'arrived');
	const left = focusOracle({ activeElement: 'BUTTON#go' }, { activeElement: 'BODY' }, { elementSelector: '#go' });
	assert.equal(left.direction, 'left');
});

test('errors oracle separates console, page errors and failed requests', () => {
	const result = errorsOracle([
		{ type: 'console', level: 'error', text: 'Uncaught TypeError' },
		{ type: 'console', level: 'log', text: 'fine' },
		{ type: 'pageerror', message: 'SyntaxError' },
		{ type: 'requestfailed', url: 'https://a.test/api' },
	]);
	assert.equal(result.changed, true);
	assert.equal(result.consoleErrors.length, 1);
	assert.equal(result.pageErrors.length, 1);
	assert.equal(result.failedRequests.length, 1);
});

test('form validation oracle separates native from custom messages', () => {
	const result = formValidationOracle({ fieldValidity: { valueMissing: false, typeMismatch: true }, messageShown: 'Enter a valid email', messageAssociated: true });
	assert.equal(result.changed, true);
	assert.equal(result.native.valid, false);
	assert.deepEqual(result.native.failedConstraints, ['typeMismatch']);
	assert.equal(result.custom.associated, true);
	assert.equal(result.custom.text, 'Enter a valid email');
});

test('observeOutcome aggregates dispatched + changed channels honestly', () => {
	const observation = observeOutcome({
		dispatched: true,
		channels: { navigation: navigationOracle({ url: 'a' }, { url: 'a' }), content: contentOracle({ text: 'x' }, { text: 'y' }) },
	});
	assert.equal(observation.dispatched, true);
	assert.equal(observation.observableChanged, true);
	assert.deepEqual(observation.changedChannels, ['content']);

	const noChange = observeOutcome({ dispatched: true, channels: { navigation: navigationOracle({ url: 'a' }, { url: 'a' }) } });
	assert.equal(noChange.observableChanged, false);
});
