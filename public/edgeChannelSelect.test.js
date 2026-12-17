import test from 'node:test';
import assert from 'node:assert/strict';
import { edgeChannelOptions, browserChannelForRun, edgeChannelSelectVisible, edgeChannelHint, EDGE_CHANNEL_LABELS } from './edgeChannelSelect.js';

const caps = names => ({ channels: names.map(name => ({ channel: name, status: 'AVAILABLE' })) });
const capsMixed = rows => ({ channels: rows.map(([name, status]) => ({ channel: name, status })) });

test('P13-2: installed-only options in stable-first display order', () => {
	const { options, unavailable } = edgeChannelOptions(capsMixed([['beta', 'AVAILABLE'], ['stable', 'AVAILABLE'], ['canary', 'NOT_INSTALLED']]));
	assert.deepEqual(options, ['stable', 'beta']);
	assert.deepEqual(unavailable, ['canary']);
});

test('P13-2: all four installed channels keep the canonical order', () => {
	const { options, unavailable } = edgeChannelOptions(caps(['canary', 'dev', 'beta', 'stable']));
	assert.deepEqual(options, ['stable', 'beta', 'dev', 'canary']);
	assert.deepEqual(unavailable, []);
});

test('P13-2: nothing discovered → no options (env default applies, never fabricated)', () => {
	assert.deepEqual(edgeChannelOptions(null).options, []);
	assert.deepEqual(edgeChannelOptions({}).options, []);
	assert.deepEqual(edgeChannelOptions({ channels: [] }).options, []);
	assert.deepEqual(edgeChannelOptions({ channels: [{ channel: 'beta', status: 'NOT_INSTALLED' }] }).options, []);
});

test('P13-2: the legacy availability flag also counts as installed', () => {
	const { options } = edgeChannelOptions({ channels: [{ channel: 'stable', available: true }] });
	assert.deepEqual(options, ['stable']);
});

test('P13-2: labels exist for every channel', () => {
	for (const name of ['stable', 'beta', 'dev', 'canary']) {
		assert.ok(EDGE_CHANNEL_LABELS[name], name);
	}
	assert.equal(EDGE_CHANNEL_LABELS.stable, 'Stable (default)');
});

test('P13-2: browserChannelForRun pins non-stable installed channels for edge runs', () => {
	const options = edgeChannelOptions(caps(['stable', 'beta']));
	assert.equal(browserChannelForRun('beta', { engine: 'edge', options }), 'beta');
	assert.equal(browserChannelForRun('dev', { engine: 'edge', options }), undefined, 'dev not installed');
});

test('P13-2: stable selection is NOT pinned (it IS the env default)', () => {
	const options = edgeChannelOptions(caps(['stable']));
	assert.equal(browserChannelForRun('stable', { engine: 'edge', options }), undefined);
	assert.equal(browserChannelForRun('', { engine: 'edge', options }), undefined);
	assert.equal(browserChannelForRun(null, { engine: 'edge', options }), undefined);
});

test('P13-2: non-Edge engines never send a channel', () => {
	const options = edgeChannelOptions(caps(['stable', 'beta']));
	for (const engine of ['chromium', 'firefox', 'webkit']) {
		assert.equal(browserChannelForRun('beta', { engine, options }), undefined);
	}
	assert.equal(browserChannelForRun('beta', {}), undefined);
});

test('P13-2: no discovery evidence → no pin (never fake channel knowledge)', () => {
	assert.equal(browserChannelForRun('beta', { engine: 'edge', options: { options: [] } }), undefined);
});

test('P13-2: select visibility — edge with options, or honest fetch-failed state', () => {
	const options = edgeChannelOptions(caps(['stable']));
	assert.equal(edgeChannelSelectVisible({ engine: 'edge', options }), true);
	assert.equal(edgeChannelSelectVisible({ engine: 'edge', options: { options: [] }, fetchFailed: true }), true);
	assert.equal(edgeChannelSelectVisible({ engine: 'edge', options: { options: [] } }), false);
	assert.equal(edgeChannelSelectVisible({ engine: 'chromium', options }), false);
	assert.equal(edgeChannelSelectVisible({}), false);
});

test('P13-2: honest hint text per state', () => {
	assert.match(edgeChannelHint({ options: { options: ['stable', 'beta'], unavailable: [] } }), /2 channels installed/);
	assert.match(edgeChannelHint({ options: { options: ['stable'], unavailable: ['beta', 'dev'] } }), /Not installed: beta, dev/);
	assert.match(edgeChannelHint({ options: { options: [] } }), /No Edge channels were detected/);
	assert.match(edgeChannelHint({ fetchFailed: true }), /could not be checked/);
});
