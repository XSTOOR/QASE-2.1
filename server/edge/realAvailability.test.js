/**
 * Edge real-availability probe tests (PROMPT 00, ticket #24334).
 * EDGE-AVL-001…
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	resolveEdgeRealAvailability,
	edgeRealAvailabilitySync,
	edgeSupportOverlay,
	resetEdgeRealAvailabilityCache,
	EDGE_REAL_STATUS,
} from './realAvailability.js';

test.beforeEach(() => resetEdgeRealAvailabilityCache());

function fakeRegistry(entry) {
	// localBrowserRegistry.localBrowserEntry is ESM-imported; the probe is
	// exercised through the real registry on this host (binary present) and
	// through env-driven branches here. A separate browser-gated suite covers
	// the live path.
	return entry;
}

test('EDGE-AVL-001 disabled layer → honest unavailable, no probe claims', async () => {
	const result = await resolveEdgeRealAvailability({ env: {}, force: true });
	assert.equal(result.status, EDGE_REAL_STATUS.UNAVAILABLE);
	assert.match(result.reason, /QASE_EDGE_ENABLED/);
	assert.equal(result.executablePath, null);
});

test('EDGE-AVL-002 explicit override beats the registry', async () => {
	const result = await resolveEdgeRealAvailability({
		env: { QASE_EDGE_ENABLED: 'true', QASE_EDGE_EXECUTABLE_PATH: '/opt/custom-edge/msedge' },
		force: true,
	});
	assert.equal(result.status, EDGE_REAL_STATUS.READY);
	assert.equal(result.executablePath, '/opt/custom-edge/msedge');
});

test('EDGE-AVL-003 registry probe result is TTL-cached (no re-probe inside the window)', async () => {
	let clock = 1000;
	const now = () => clock;
	await resolveEdgeRealAvailability({ env: { QASE_EDGE_ENABLED: 'true' }, force: true, ttlMs: 60_000, now });
	const cached = await resolveEdgeRealAvailability({ env: { QASE_EDGE_ENABLED: 'true' }, ttlMs: 60_000, now });
	assert.equal(cached.checkedAt, new Date(1000).toISOString()); // served from cache at the same tick
	clock = 2000; // advance the clock past… still inside the TTL
	const stillCached = await resolveEdgeRealAvailability({ env: { QASE_EDGE_ENABLED: 'true' }, ttlMs: 60_000, now });
	assert.equal(stillCached.checkedAt, new Date(1000).toISOString()); // cache still fresh — no re-probe
	const reprobe = await resolveEdgeRealAvailability({ env: { QASE_EDGE_ENABLED: 'true' }, force: true, now });
	assert.equal(reprobe.checkedAt, new Date(2000).toISOString()); // force re-probed → new timestamp
});

test('EDGE-AVL-004 sync accessor only surfaces a cached READY probe', async () => {
	assert.equal(edgeRealAvailabilitySync(), null); // nothing cached yet
	await resolveEdgeRealAvailability({ env: {}, force: true }); // unavailable
	assert.equal(edgeRealAvailabilitySync(), null); // unavailable result is not surfaced sync
});

test('EDGE-AVL-005 support overlay only exists for READY probes', async () => {
	assert.equal(edgeSupportOverlay({ status: 'unavailable', reason: 'x' }), null);
	assert.equal(edgeSupportOverlay(null), null);
	const ready = {
		status: EDGE_REAL_STATUS.READY,
		reason: 'Real Microsoft Edge binary present in the local browser registry.',
		executablePath: '/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
		version: '124.0.2478.67',
		checkedAt: new Date().toISOString(),
	};
	const overlay = edgeSupportOverlay(ready);
	assert.equal(overlay.status, 'supported');
	assert.equal(overlay.realEdge, true);
	assert.equal(overlay.engineEquivalent, false);
	assert.equal(overlay.edge.executablePath, ready.executablePath);
	assert.equal(overlay.edge.version, ready.version);
});

test('EDGE-AVL-006 live host check: this container has the registry Edge binary', async () => {
	const result = await resolveEdgeRealAvailability({ env: { QASE_EDGE_ENABLED: 'true' }, force: true });
	assert.equal(result.status, EDGE_REAL_STATUS.READY, `expected the real Edge binary on this host: ${result.reason}`);
	assert.match(result.executablePath, /msedge|microsoft-edge/);
	assert.ok(result.version);
});
