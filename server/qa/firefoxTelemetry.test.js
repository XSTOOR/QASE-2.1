import test from 'node:test';
import assert from 'node:assert/strict';
import { blockedTelemetryCounter } from './browser.js';

test('Firefox pixel beacon is classified only after a third-party write is refused', () => {
	const classify = ({ origin = 'https://fixture.test', type = 'beacon', redirect = false, sub = false, ...event } = {}) => {
		const frame = { page: () => ({ mainFrame: () => sub ? {} : frame, url: () => origin }) };
		return blockedTelemetryCounter({ kind: 'write_blocked', method: 'POST', url: 'https://www.facebook.com/tr/', navigation: false, ...event },
			{ redirectedFrom: () => redirect, frame: () => frame, resourceType: () => type });
	};
	assert.equal(classify(), 'blockedPixelPosts');
	assert.equal(classify({ navigation: true, sub: true, type: 'document' }), 'blockedPixelPosts');
	for (const change of [{ type: 'fetch' }, { method: 'PUT' }, { kind: 'policy' }, { redirect: true }, { sub: true },
		{ origin: 'https://m.facebook.com' }, { url: 'https://fixture.test/tr/' }, { url: 'https://www.facebook.com/update' },
		{ navigation: true }, { url: 'http://www.facebook.com/tr/' }]) assert.equal(classify(change), undefined);
});
