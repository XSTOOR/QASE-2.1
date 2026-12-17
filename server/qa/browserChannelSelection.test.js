import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBrowserChannelSelection, EDGE_RUN_CHANNEL_NAMES, EDGE_RUN_CHANNEL_IDS } from './browserChannelSelection.js';

test('P13-2: the Edge channel vocabulary mirrors the server side (4 names, 4 ids)', () => {
	assert.deepEqual(EDGE_RUN_CHANNEL_NAMES, ['stable', 'beta', 'dev', 'canary']);
	assert.deepEqual(EDGE_RUN_CHANNEL_IDS, { msedge: 'stable', 'msedge-beta': 'beta', 'msedge-dev': 'dev', 'msedge-canary': 'canary' });
});

test('P13-2: each channel name and id normalizes to its name for edge runs', () => {
	for (const name of EDGE_RUN_CHANNEL_NAMES) {
		assert.equal(normalizeBrowserChannelSelection(name, { engine: 'edge' }), name, `name ${name}`);
	}
	for (const [id, name] of Object.entries(EDGE_RUN_CHANNEL_IDS)) {
		assert.equal(normalizeBrowserChannelSelection(id, { engine: 'edge' }), name, `id ${id}`);
	}
});

test('P13-2: absent selection → undefined for every engine (env default applies)', () => {
	for (const engine of ['edge', 'chromium', 'firefox', 'webkit']) {
		assert.equal(normalizeBrowserChannelSelection(undefined, { engine }), undefined);
		assert.equal(normalizeBrowserChannelSelection(null, { engine }), undefined);
		assert.equal(normalizeBrowserChannelSelection('', { engine }), undefined);
	}
	assert.equal(normalizeBrowserChannelSelection(undefined, {}), undefined);
});

test('P13-2: unknown channel is rejected honestly (never a guess, never stable fallback)', () => {
	assert.throws(() => normalizeBrowserChannelSelection('nightly', { engine: 'edge' }), /unknown Edge channel "nightly"/);
	assert.throws(() => normalizeBrowserChannelSelection('MSEDGE', { engine: 'edge' }), /unknown Edge channel "MSEDGE"/);
	assert.throws(() => normalizeBrowserChannelSelection('msedge-canary-stable', { engine: 'edge' }), /unknown Edge channel/);
});

test('P13-2: non-string channel is rejected', () => {
	assert.throws(() => normalizeBrowserChannelSelection(42, { engine: 'edge' }), /invalid browser channel selection/);
	assert.throws(() => normalizeBrowserChannelSelection(['beta'], { engine: 'edge' }), /invalid browser channel selection/);
});

test('P13-2: a channel for a NON-Edge engine is refused (before the session exists)', () => {
	for (const engine of ['chromium', 'firefox', 'webkit']) {
		assert.throws(() => normalizeBrowserChannelSelection('beta', { engine }), /only supported for Microsoft Edge runs/);
	}
	assert.throws(() => normalizeBrowserChannelSelection('msedge-beta', { engine: 'chromium' }), /only supported for Microsoft Edge runs/);
});

test('P13-2: no engine given with a channel → refused as chromium', () => {
	assert.throws(() => normalizeBrowserChannelSelection('stable', {}), /not "chromium"/);
});
