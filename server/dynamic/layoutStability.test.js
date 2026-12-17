/**
 * SF6 (#23278) unit tests — layout stability + monitor guard.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DEFAULT_STABILITY_LIMITS,
	STABILITY_STATUSES,
	computeStability,
	measureLayoutStability,
	monitorGuard,
} from './layoutStability.js';

test('computeStability — quiet samples → stable', () => {
	const s = [
		{ '#a': { x: 10, y: 10 }, '#b': { x: 0, y: 100 } },
		{ '#a': { x: 10, y: 10 }, '#b': { x: 0, y: 100 } },
		{ '#a': { x: 10, y: 10 }, '#b': { x: 0, y: 100 } },
	];
	const v = computeStability(s);
	assert.equal(v.status, STABILITY_STATUSES.STABLE);
	assert.equal(v.movers.length, 0);
	assert.equal(v.method, 'geometry-approximation');
	assert.ok(v.note.includes('Not official CLS'));
});

test('computeStability — mover → unstable with movers listed', () => {
	const s = [
		{ '#a': { x: 10, y: 10 } },
		{ '#a': { x: 10, y: 10 } },
		{ '#a': { x: 90, y: 10 } },
	];
	const v = computeStability(s);
	assert.equal(v.status, STABILITY_STATUSES.UNSTABLE);
	assert.equal(v.movers.length, 1);
	assert.equal(v.movers[0].movePx, 80);
});

test('computeStability — mover that settles → stable via quiet passes', () => {
	const s = [
		{ '#a': { x: 10, y: 0 } },
		{ '#a': { x: 50, y: 0 } },
		{ '#a': { x: 50, y: 0 } },
		{ '#a': { x: 50, y: 0 } },
	];
	const v = computeStability(s);
	assert.equal(v.status, STABILITY_STATUSES.STABLE);
	// Trailing quiet pairs: (2→3), (1→2) = 2; the (0→1) pair moved.
	assert.equal(v.quietRuns, 2);
});

test('computeStability — vanished elements are not movers', () => {
	const s = [
		{ '#a': { x: 10, y: 10 }, '#gone': { x: 5, y: 5 } },
		{ '#a': { x: 10, y: 10 } },
	];
	const v = computeStability(s);
	assert.equal(v.movers.find(m => m.selector === '#gone'), undefined);
});

test('computeStability — <2 samples → skipped', () => {
	assert.equal(computeStability([]).status, STABILITY_STATUSES.SKIPPED);
	assert.equal(computeStability([{ '#a': { x: 0, y: 0 } }]).status, STABILITY_STATUSES.SKIPPED);
	assert.equal(computeStability(null).status, STABILITY_STATUSES.SKIPPED);
});

test('measureLayoutStability — no page → skipped', async () => {
	const r = await measureLayoutStability({ page: null });
	assert.equal(r.status, STABILITY_STATUSES.SKIPPED);
	assert.equal(r.method, 'geometry-approximation');
});

test('measureLayoutStability — official available → defers honestly', async () => {
	const r = await measureLayoutStability({ page: {}, officialAvailable: true });
	assert.equal(r.status, STABILITY_STATUSES.OFFICIAL_SUPPORTED);
	assert.equal(r.method, 'official-cls');
});

test('monitorGuard — throwing monitor records error and returns null', async () => {
	const seen = [];
	let calls = 0;
	const guarded = monitorGuard('probe', async () => { calls += 1; throw new Error('boom ' + calls); }, { onError: rec => seen.push(rec) });
	const r1 = await guarded();
	assert.equal(r1, null);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].monitor, 'probe');
	assert.equal(seen[0].message, 'boom 1');
});

test('monitorGuard — disables after max errors', async () => {
	let calls = 0;
	const seen = [];
	const guarded = monitorGuard('m', async () => { calls += 1; throw new Error('x'); }, { onError: rec => seen.push(rec), maxErrors: 2 });
	await guarded(); await guarded(); await guarded();
	// The third call short-circuits (disabled) without invoking the monitor.
	assert.equal(calls, 2);
	assert.equal(seen.length, 2);
	assert.equal(seen[1].disabled, true);
});

test('monitorGuard — successful fn passes through', async () => {
	const guarded = monitorGuard('ok', async (v) => v * 2);
	assert.equal(await guarded(21), 42);
});

test('DEFAULT_STABILITY_LIMITS — bounded', () => {
	assert.ok(DEFAULT_STABILITY_LIMITS.maxElements <= 100);
	assert.ok(DEFAULT_STABILITY_LIMITS.maxPasses <= 20);
	assert.ok(DEFAULT_STABILITY_LIMITS.passIntervalMs <= 2000);
});
