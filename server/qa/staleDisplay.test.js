/**
 * #24397 stale-display hardening: after a warm container replacement, the
 * Xvfb lock+socket files linger while the X server itself is dead. A socket
 * that no longer ACCEPTS connections must be treated as stale: removed and
 * replaced by a fresh Xvfb, so the WebKit (Safari engine-equivalent) launch
 * succeeds. This was half of the incident's root cause.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';

// ensureXvfb hardcodes /tmp paths; we exercise the logic against the real
// /tmp (disposable test artifacts, cleaned up after each test).
const LOCK = '/tmp/.X7777-lock';
const SOCKET = '/tmp/.X11-unix/X7777';

function cleanFixtures() {
	for (const p of [LOCK, SOCKET]) { try { rmSync(p, { force: true }); } catch { /* ok */ } }
}

/** Fresh module instance per test (the xvfb cache is module-scoped). */
const freshModule = async () => import('../browserEngines.js?fresh=' + Math.random().toString(16).slice(2));

test('stale socket (no listener) is detected, removed, fresh Xvfb starts', { skip: process.platform !== 'linux' }, async () => {
	cleanFixtures();
	// The zombie-display state: lock + socket FILE present, no X server behind them.
	writeFileSync(LOCK, String(process.pid));
	mkdirSync('/tmp/.X11-unix', { recursive: true });
	writeFileSync(SOCKET, '');
	const { ensureXvfb } = await freshModule();
	const result = await ensureXvfb(':7777');
	assert.ok(result?.ready, 'fresh display must be started');
	assert.ok(result?.proc, 'a real Xvfb process is running (not the stale state)');
	result.proc?.kill?.();
	cleanFixtures();
});

test('live socket (listener accepts) is reused, no new Xvfb', { skip: process.platform !== 'linux' }, async () => {
	cleanFixtures();
	// A REAL unix-socket listener accepting connections.
	const server = createServer(socket => socket.end());
	await new Promise(resolve => server.listen(SOCKET, resolve));
	const { ensureXvfb } = await freshModule();
	const result = await ensureXvfb(':7777');
	assert.ok(result?.ready, 'live display is reported ready');
	assert.equal(result?.proc, null, 'no new Xvfb process — the live one is reused');
	await new Promise(resolve => server.close(resolve));
	cleanFixtures();
});

test('no display state at all: fresh Xvfb starts normally', { skip: process.platform !== 'linux' }, async () => {
	cleanFixtures();
	const { ensureXvfb } = await freshModule();
	const result = await ensureXvfb(':7777');
	assert.ok(result?.ready);
	assert.ok(result?.proc);
	result.proc?.kill?.();
	cleanFixtures();
});

test.after(() => cleanFixtures());
