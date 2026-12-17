import test from 'node:test';
import assert from 'node:assert/strict';
import { EXECUTORS } from './executors.js';

for (const stall of ['press', 'inspect', 'close']) test('Firefox public keyboard deadline releases the worker on a stalled ' + stall, { timeout: 2000 }, async () => {
	const never = () => new Promise(() => {});
	let presses = 0, closes = 0, isolated;
	const page = {
		getByRole: () => ({ count: async () => 1 }),
		mouse: { click: async () => {} },
		keyboard: { press: async () => { presses++; if (stall === 'press') await never(); } },
		evaluate: async () => {
			if (!presses) return { h1: 1, focusables: 2, documentId: 42 };
			if (stall === 'inspect') await never();
			return { tag: 'button', key: String(presses), ring: true };
		},
		close: async () => { closes++; if (stall === 'close') await never(); }
	};
	const ctx = { browser: { engine: 'firefox' }, publicBatch: true, profile: { name: 'desktop' },
		deadline: Date.now() + 80, open: async (_, opts) => { isolated = opts.isolated; return { page, log: {} }; } };
	const result = await EXECUTORS.keyboard(ctx, { targets: ['https://fixture.test/'] });
	assert.ok(isolated);
	assert.equal(closes, 1);
	assert.equal(presses, stall === 'close' ? 4 : 1);
	assert.equal(result.tested, 0);
	assert.match(result.inconclusive, /deadline/i);
	assert.equal(result.candidates.length, 0);
});

test('a late keyboard page closes without dispatching an action after expiry', { timeout: 2000 }, async () => {
	const wait = Promise.withResolvers();
	let closed = 0, actions = 0;
	const ctx = { browser: { engine: 'firefox' }, publicBatch: true, deadline: Date.now() + 50, open: () => wait.promise };
	const result = await EXECUTORS.keyboard(ctx, { targets: ['https://fixture.test/'] });
	assert.match(result.inconclusive, /deadline/);
	wait.resolve({ page: { getByRole: () => { actions++; }, close: async () => { closed++; } } });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(actions, 0);
	assert.equal(closed, 1);
});
