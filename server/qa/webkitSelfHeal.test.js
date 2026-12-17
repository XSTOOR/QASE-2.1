/**
 * #24397 permanent resolution tests: WebKit self-heal behavior with fully
 * mocked launch probes and install commands. No real browser, no apt.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webkitSelfHeal } from './webkitSelfHeal.js';

const silent = { log() {}, warn() {} };

function makeEngineProbe(results) {
	let calls = 0;
	return async () => {
		const r = results[Math.min(calls, results.length - 1)];
		calls += 1;
		if (r.ok) return { available: true, type: { launch: async () => ({ close: async () => {} }) }, launch: {} };
		if (r.reason) return { available: false, reason: r.reason };
		throw new Error(r.error);
	};
}

test('healthy WebKit: no repair, healed=false, ok=true', async () => {
	const probe = makeEngineProbe([{ ok: true }]);
	const runs = [];
	const result = await webkitSelfHeal({ resolveEngine: probe, logger: silent, runImpl: async (c, a) => { runs.push([c, a]); return { ok: true, out: '' }; } });
	assert.deepEqual(result, { healed: false, ok: true });
	assert.equal(runs.length, 0);
});

test('missing-library failure: installs then re-probes OK (healed=true)', async () => {
	const probe = makeEngineProbe([
		{ ok: false, error: 'error while loading shared libraries: libgstreamer-1.0.so.0: cannot open shared object file: No such file or directory' },
		{ ok: true }
	]);
	const runs = [];
	const result = await webkitSelfHeal({ resolveEngine: probe, logger: silent, runImpl: async (c, a) => { runs.push([c, a]); return { ok: true, out: '' }; } });
	assert.deepEqual(result, { healed: true, ok: true });
	assert.equal(runs.length, 1);
	assert.match(runs[0][0] + ' ' + runs[0][1].join(' '), /install-deps webkit/);
});

test('missing-library failure: first install fails, falls back to apt list, then probe OK', async () => {
	const probe = makeEngineProbe([
		{ ok: false, error: 'MiniBrowser: error while loading shared libraries: libgtk-4.so.1: cannot open shared object file' },
		{ ok: true }
	]);
	const runs = [];
	const result = await webkitSelfHeal({ resolveEngine: probe, logger: silent, runImpl: async (c, a) => {
		runs.push([c, a]);
		// 'npx' (install-deps) fails; the apt fallback succeeds.
		return { ok: !a.includes('install-deps'), out: 'apt error' };
	} });
	assert.equal(result.healed, true);
	// sudo-npx and npx install-deps both fail, then sudo apt-get succeeds → 3 attempts.
	assert.equal(runs.length, 3);
	assert.match(runs[2][1].join(' '), /libwebkitgtk-6\.0-4/);
});

test('non-library failure (no display): NO repair attempted, honest failure returned', async () => {
	const probe = makeEngineProbe([{ ok: false, error: 'No display available for the WebKit (Safari engine) browser.' }]);
	const runs = [];
	const result = await webkitSelfHeal({ resolveEngine: probe, logger: silent, runImpl: async (c, a) => { runs.push([c, a]); return { ok: true, out: '' }; } });
	assert.equal(result.healed, false);
	assert.equal(result.ok, false);
	assert.match(result.error, /No display available/);
	assert.equal(runs.length, 0);
});

test('engine unavailable reason: no repair, honest failure', async () => {
	const probe = makeEngineProbe([{ ok: false, reason: 'engine not installed' }]);
	const result = await webkitSelfHeal({ resolveEngine: probe, logger: silent, runImpl: async () => ({ ok: true, out: '' }) });
	assert.equal(result.ok, false);
	assert.match(result.error, /engine not installed/);
});

test('repair attempted but still broken: ok=false with real second error', async () => {
	const probe = makeEngineProbe([
		{ ok: false, error: 'error while loading shared libraries: libgstreamer-1.0.so.0' },
		{ ok: false, error: 'error while loading shared libraries: libwebkitgtk-6.0.so.4' }
	]);
	const result = await webkitSelfHeal({ resolveEngine: probe, logger: silent, runImpl: async () => ({ ok: true, out: '' }) });
	assert.equal(result.healed, false);
	assert.equal(result.ok, false);
	assert.match(result.error, /libwebkitgtk-6\.0\.so\.4/);
});

test('probe throws directly (launch throw): treated as failure, not a crash', async () => {
	let calls = 0;
	const probe = async () => {
		calls += 1;
		if (calls === 1) throw new Error('error while loading shared libraries: libgstreamer-1.0.so.0');
		return { available: true, type: { launch: async () => ({ close: async () => {} }) }, launch: {} };
	};
	const result = await webkitSelfHeal({ resolveEngine: probe, logger: silent, runImpl: async () => ({ ok: true, out: '' }) });
	assert.deepEqual(result, { healed: true, ok: true });
});
