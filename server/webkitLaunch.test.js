import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { displayAlive } from './browserEngines.js';
import { launchEngine } from './qa/browser.js';

test('a lock file left by a dead Xvfb is not a working display', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlock-'));
	const lock = path.join(dir, '.X77-lock');
	fs.writeFileSync(lock, `${process.pid}\n`);
	assert.equal(displayAlive(lock), true, 'a live PID is a live display');
	fs.writeFileSync(lock, '999999\n');
	assert.equal(displayAlive(lock), false, 'a dead PID is a stale lock');
	fs.writeFileSync(lock, '');
	assert.equal(displayAlive(lock), false);
	assert.equal(displayAlive(lock, { exitCode: null, killed: false }), true);
	assert.equal(displayAlive(lock, { exitCode: 1, killed: false }), false);
});

test('WebKit that dies on start gets a restarted display and one more try', async () => {
	const restarts = [];
	let launches = 0;
	const engine = { id: 'webkit', launch: { executablePath: '/mini' }, type: { launch: async () => { launches++; throw new Error('browserType.launch: Target page, context or browser has been closed'); } } };
	const fresh = { id: 'webkit', launch: { executablePath: '/mini' }, type: { launch: async () => { launches++; return 'browser'; } } };
	const browser = await launchEngine(engine, true, { ensureDisplay: async (_d, options) => { restarts.push(options?.restart ?? false); return { ready: true }; }, resolve: async () => fresh });
	assert.equal(browser, 'browser');
	assert.equal(launches, 2);
	assert.deepEqual(restarts, [true]);
});

test('a second WebKit failure says what to fix', async () => {
	const broken = { id: 'webkit', launch: {}, type: { launch: async () => { throw new Error('browserType.launch: Target page, context or browser has been closed'); } } };
	await assert.rejects(launchEngine(broken, true, { ensureDisplay: async () => ({ ready: true }), resolve: async () => broken }), error => error.code === 'ENGINE_UNAVAILABLE' && /install --with-deps webkit/.test(error.message));
});

test('other engines are not retried', async () => {
	const chromiumFail = { id: 'chromium', launch: {}, type: { launch: async () => { throw new Error('boom'); } } };
	await assert.rejects(launchEngine(chromiumFail, true, { ensureDisplay: async () => { throw new Error('should not restart'); } }), /boom/);
});
