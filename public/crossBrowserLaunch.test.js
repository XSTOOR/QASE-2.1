/**
 * UCB-05 (#24464) — cross-browser launch selection tests (pure module).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCrossBrowserEngines, isLauncherFanoutEngine, LAUNCHER_FANOUT_ENGINES, CROSS_BROWSER_LAUNCH_MAX, FANOUT_ENGINE_LABELS, ENGINE_IDS } from './crossBrowserLaunch.js';
import { ENGINE_IDS as SERVER_ENGINE_IDS } from '../server/browserEngines.js';

test('normalization: dedupe, case-trim, junk dropped, empty stays empty', () => {
	assert.deepEqual(normalizeCrossBrowserEngines([]), []);
	assert.deepEqual(normalizeCrossBrowserEngines(null), []);
	assert.deepEqual(normalizeCrossBrowserEngines('edge'), []);
	assert.deepEqual(normalizeCrossBrowserEngines(['edge', 'edge', ' EDGE ']), ['edge']);
	assert.deepEqual(normalizeCrossBrowserEngines(['edge', 'firefox', 'webkit', 'safari', 'junk']), ['edge', 'firefox', 'webkit']);
	// safari is NEVER an engine id (browser environment, not engine).
	assert.deepEqual(normalizeCrossBrowserEngines(['safari']), []);
});

test('cap at the fan-out bound', () => {
	assert.deepEqual(normalizeCrossBrowserEngines(['chromium', 'edge', 'firefox', 'webkit']), ['chromium', 'edge', 'firefox', 'webkit']);
	assert.equal(CROSS_BROWSER_LAUNCH_MAX, 4);
	// Capping cannot happen from the UI (only 4 ids exist) but the module
	// honors the bound anyway — proof with a padded array.
	assert.equal(normalizeCrossBrowserEngines(['chromium', 'edge', 'firefox', 'webkit', 'chromium']).length, 4);
});

test('isLauncherFanoutEngine', () => {
	assert.equal(isLauncherFanoutEngine('edge'), true);
	assert.equal(isLauncherFanoutEngine('webkit'), true);
	assert.equal(isLauncherFanoutEngine('safari'), false);
	assert.equal(isLauncherFanoutEngine(42), false);
	assert.equal(isLauncherFanoutEngine(undefined), false);
});

test('engine list mirrors the server ENGINE_IDS (no drift)', () => {
	assert.deepEqual([...LAUNCHER_FANOUT_ENGINES].sort(), [...SERVER_ENGINE_IDS].sort());
	// ENGINE_IDS export matches too (documented duplicate).
	assert.deepEqual([...ENGINE_IDS].sort(), [...SERVER_ENGINE_IDS].sort());
});

test('labels: honest, no safari-as-engine, all offered engines labeled', () => {
	for (const id of LAUNCHER_FANOUT_ENGINES) {
		assert.ok(FANOUT_ENGINE_LABELS[id], `label exists for ${id}`);
	}
	assert.equal(FANOUT_ENGINE_LABELS.edge, 'Microsoft Edge (branded binary)');
	assert.match(FANOUT_ENGINE_LABELS.webkit, /Safari engine/);
	assert.equal(FANOUT_ENGINE_LABELS.safari, undefined);
});
