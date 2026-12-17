/**
 * Safari DOM Phase 04 — Frame-switching service tests (#23653).
 *
 * LABELED FAKES only: a fake driver implementing the W3C switchTo surface
 * (frame/parentFrame/defaultContent) — the exact commands the service wraps.
 * Never presented as proof of native Safari behavior. Live Safari validation
 * deferred (deviation authorized 2026-12-08).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameSwitchingService, FRAME_SWITCH_TIMEOUT_ENV } from './frameSwitching.js';

/** FAKE — W3C-style driver with an instrumented switchTo surface. */
function fakeDriver({ frames = ['frame-a', 'frame-b'], switchDelayMs = 0, failSwitches = null, failOperations = null, restoreFails = false } = {}) {
	const state = { current: null, log: [] };
	return {
		_label: 'FAKE_W3C_WEBDRIVER_DRIVER',
		state,
		switchTo: {
			async frame(frame) {
				if (switchDelayMs) await new Promise(r => setTimeout(r, switchDelayMs));
				state.log.push(['frame', frame]);
				if (failSwitches?.has(frame)) {
					const error = new Error(`no such frame: ${frame}`);
					error.name = 'NoSuchFrameError';
					throw error;
				}
				if (!frames.includes(frame) && typeof frame !== 'number') {
					const error = new Error(`no such frame: ${frame}`);
					error.name = 'NoSuchFrameError';
					throw error;
				}
				state.current = frame;
			},
			async parentFrame() {
				state.log.push(['parentFrame']);
				state.current = frames[0];
			},
			async defaultContent() {
				state.log.push(['defaultContent']);
				if (restoreFails) throw new Error('session gone');
				state.current = null;
			}
		},
		async fakeOperationInFrame() { return state.current; }
	};
}

test('switches main → iframe → nested → parent → default content (IF-005/006 round-trip)', async () => {
	const driver = fakeDriver({ frames: ['frame-outer', 'frame-inner'] });
	const service = createFrameSwitchingService({ driver, timeoutMs: 500 });
	await service.switchToFrame('frame-outer');
	assert.equal(driver.state.current, 'frame-outer');
	await service.switchToFrame('frame-inner');
	assert.equal(driver.state.current, 'frame-inner');
	await service.switchToParentFrame();
	await service.switchToDefaultContent();
	assert.equal(driver.state.current, null, 'back at default content');
	const commands = driver.state.log.map(e => e[0]);
	assert.deepEqual(commands, ['frame', 'frame', 'parentFrame', 'defaultContent']);
});

test('runWithFrame runs the operation INSIDE the frame and always restores default content', async () => {
	const driver = fakeDriver({ frames: ['frame-a'] });
	const service = createFrameSwitchingService({ driver, timeoutMs: 500 });
	const result = await service.runWithFrame('frame-a', async () => {
		return { ok: true, status: 'initialized', data: { current: driver.state.current } };
	});
	assert.equal(result.ok, true);
	assert.equal(result.data.current, 'frame-a', 'operation ran in the frame context');
	const last = driver.state.log[driver.state.log.length - 1];
	assert.equal(last[0], 'defaultContent', 'context restored after operation');
	assert.equal(driver.state.current, null);
});

test('runWithFrame restores default content even when the operation throws', async () => {
	const driver = fakeDriver({ frames: ['frame-a'] });
	const service = createFrameSwitchingService({ driver, timeoutMs: 500 });
	const result = await service.runWithFrame('frame-a', async () => {
		throw new Error('inspection blew up');
	});
	assert.equal(result.ok, false);
	assert.match(result.reason, /inspection blew up/);
	const last = driver.state.log[driver.state.log.length - 1];
	assert.equal(last[0], 'defaultContent', 'restore still happened in finally');
});

test('stale frame reference: one bounded reacquire retry, then honest failure (ERR-001)', async () => {
	const driver = fakeDriver({ frames: ['frame-a'] });
	// First switch throws NoSuchFrameError, second succeeds.
	let callCount = 0;
	const originalFrame = driver.switchTo.frame.bind(driver.switchTo);
	driver.switchTo.frame = async frame => {
		callCount += 1;
		if (callCount === 1) {
			const error = new Error('stale element reference');
			error.name = 'StaleElementReferenceError';
			throw error;
		}
		return originalFrame(frame);
	};
	const service = createFrameSwitchingService({ driver, timeoutMs: 500 });
	const result = await service.runWithFrame('frame-a', async () => ({ ok: true, status: 'initialized', data: {} }));
	assert.equal(result.ok, true, 'retry recovered the stale reference');
	const stats = service.stats();
	assert.equal(stats.staleRetried, 1, 'exactly one stale retry recorded');
});

test('stale frame that never recovers records honest failure, inspection continues', async () => {
	const driver = fakeDriver({ frames: [] });
	const service = createFrameSwitchingService({ driver, timeoutMs: 500 });
	const result = await service.runWithFrame('frame-gone', async () => ({ ok: true }));
	assert.equal(result.ok, false);
	assert.match(result.reason, /no such frame|frame-switch|retries/i);
	// The service survives — a second, valid frame still works.
	const ok = await service.runWithFrame(0, async () => ({ ok: true, status: 'initialized', data: {} }));
	assert.equal(ok.ok, true, 'valid frame still switchable — failure isolated');
});

test('revalidate reports removed frame before switch (stale detection without retry storm)', async () => {
	const driver = fakeDriver({ frames: ['frame-a'] });
	const service = createFrameSwitchingService({ driver, timeoutMs: 500 });
	const result = await service.runWithFrame('frame-a', async () => ({ ok: true }), {
		revalidate: async () => false
	});
	assert.equal(result.ok, false);
	assert.match(result.reason, /frame removed during inspection/);
	assert.equal(driver.state.log.length, 0, 'no switch attempted on a known-stale frame');
});

test('timeout: a hung driver command resolves within the bound, recorded as a timeout', async () => {
	const driver = fakeDriver({ frames: ['frame-slow'], switchDelayMs: 4000 });
	const service = createFrameSwitchingService({ driver, timeoutMs: 50 });
	const started = Date.now();
	const result = await service.runWithFrame('frame-slow', async () => ({ ok: true }));
	const elapsed = Date.now() - started;
	assert.equal(result.ok, false);
	assert.match(result.reason, /timed out after 50ms/);
	assert.ok(elapsed < 2000, `no hang beyond the bound (elapsed ${elapsed}ms)`);
});

test('timeout is configurable via QASE_SAFARI_FRAME_SWITCH_TIMEOUT_MS', async () => {
	const driver = fakeDriver({ frames: ['frame-slow'], switchDelayMs: 2000 });
	const service = createFrameSwitchingService({ driver, env: { [FRAME_SWITCH_TIMEOUT_ENV]: '80' } });
	assert.equal(service.stats().timeoutMs, 80);
	const result = await service.runWithFrame('frame-slow', async () => ({ ok: true }));
	assert.match(result.reason, /timed out after 80ms/);
});

test('missing switchTo surface throws a clear TypeError', () => {
	assert.throws(() => createFrameSwitchingService({ driver: {} }), /W3C switchTo/);
	assert.throws(() => createFrameSwitchingService({ driver: null }), /W3C switchTo/);
});

test('failed defaultContent restore is recorded, never thrown', async () => {
	const driver = fakeDriver({ frames: ['frame-a'], restoreFails: true });
	const warnings = [];
	const service = createFrameSwitchingService({ driver, timeoutMs: 500, logger: { warn: m => warnings.push(m) } });
	const result = await service.runWithFrame('frame-a', async () => ({ ok: true, status: 'initialized', data: {} }));
	assert.equal(result.ok, true, 'operation result unaffected');
	assert.ok(warnings.some(w => /restore failed/.test(w)), 'restore failure logged');
	assert.ok(service.stats().failures >= 1, 'failure counted');
});

test('no CDP and no Chromium APIs anywhere in the module', async () => {
	const fs = await import('node:fs');
	const source = await fs.promises.readFile('server/safari/frameSwitching.js', 'utf8');
	// Strip comments (the header documents the no-CDP rule) before grepping
	// so the rule's own documentation doesn't count as a violation.
	const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
	assert.equal(/cdp|devtools|Target\.attach|chromium/i.test(codeOnly), false, 'W3C commands only');
});
