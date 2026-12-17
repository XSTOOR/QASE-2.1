/**
 * Safari snapshot configuration tests (Phase 05 · #23804).
 * SAF-DOM-0501..0506: defaults, clamping, invalid reporting, trigger parsing,
 * enable gate, version pinning — mirroring the connectionConfig test matrix.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
	SAFARI_SNAPSHOT_CONFIG_VERSION,
	SAFARI_SNAPSHOT_ENV_KEYS,
	SAFARI_SNAPSHOT_TRIGGERS,
	DEFAULT_SAFARI_SNAPSHOT_TRIGGERS,
	resolveSafariSnapshotConfig,
} from './snapshotConfig.js';

describe('safari snapshot config (#23804)', () => {
	test('SAF-DOM-0501: empty env resolves documented defaults', () => {
		const config = resolveSafariSnapshotConfig({});
		assert.equal(config.version, SAFARI_SNAPSHOT_CONFIG_VERSION);
		assert.equal(config.enabled, false, 'default gate off — Safari adapter convention');
		assert.equal(config.maxElements, 20000);
		assert.equal(config.maxDepth, 60);
		assert.deepEqual([...config.triggers], [...DEFAULT_SAFARI_SNAPSHOT_TRIGGERS]);
		assert.equal(config.minIntervalMs, 1000);
		assert.equal(config.retentionPerRun, 50);
		assert.equal(config.compareTimeoutMs, 2000);
		assert.equal(config.mutationBatchMs, 500);
		assert.equal(config.mutationBatchMax, 200);
		assert.equal(config.layoutThresholdPx, 8);
		assert.deepEqual(config.invalid, []);
		assert.deepEqual(config.clamped, []);
	});

	test('SAF-DOM-0502: out-of-range values are clamped with notes', () => {
		const config = resolveSafariSnapshotConfig({
			QASE_SAFARI_SNAPSHOT_MAX_ELEMENTS: '999999999',
			QASE_SAFARI_SNAPSHOT_MIN_INTERVAL_MS: '-5',
			QASE_SAFARI_SNAPSHOT_MAX_DEPTH: '3',
			QASE_SAFARI_SNAPSHOT_RETENTION_PER_RUN: '9999',
		});
		assert.equal(config.maxElements, 200000);
		assert.equal(config.minIntervalMs, 0);
		assert.equal(config.maxDepth, 5);
		assert.equal(config.retentionPerRun, 500);
		assert.equal(config.clamped.length, 4);
		for (const name of config.clamped) {
			assert.ok(SAFARI_SNAPSHOT_ENV_KEYS.some(k => k.key === name));
		}
	});

	test('SAF-DOM-0503: non-integer values are reported by key name, default used', () => {
		const config = resolveSafariSnapshotConfig({
			QASE_SAFARI_SNAPSHOT_COMPARE_TIMEOUT_MS: 'soon',
			QASE_SAFARI_SNAPSHOT_MUTATION_BATCH_MS: '1.5',
		});
		assert.equal(config.compareTimeoutMs, 2000);
		assert.equal(config.mutationBatchMs, 500);
		assert.equal(config.invalid.length, 2);
		assert.match(config.invalid[0], /QASE_SAFARI_SNAPSHOT_COMPARE_TIMEOUT_MS/);
	});

	test('SAF-DOM-0504: trigger parsing accepts known names, reports unknown ones, falls back when empty result', () => {
		const config = resolveSafariSnapshotConfig({
			QASE_SAFARI_SNAPSHOT_TRIGGERS: 'initial, navigation, after-action , bogus-trigger',
		});
		assert.deepEqual([...config.triggers].sort(), ['after-action', 'after-navigation', 'initial']);
		assert.equal(config.invalid.length, 1);
		assert.match(config.invalid[0], /bogus-trigger/);

		const fallback = resolveSafariSnapshotConfig({ QASE_SAFARI_SNAPSHOT_TRIGGERS: 'bogus-only' });
		assert.deepEqual([...fallback.triggers], [...DEFAULT_SAFARI_SNAPSHOT_TRIGGERS]);
		assert.equal(fallback.invalid.length, 1);
	});

	test('SAF-DOM-0505: enable gate accepts true/false and reports anything else', () => {
		assert.equal(resolveSafariSnapshotConfig({ QASE_SAFARI_SNAPSHOT_ENABLED: 'true' }).enabled, true);
		assert.equal(resolveSafariSnapshotConfig({ QASE_SAFARI_SNAPSHOT_ENABLED: 'TRUE' }).enabled, true);
		assert.equal(resolveSafariSnapshotConfig({ QASE_SAFARI_SNAPSHOT_ENABLED: 'false' }).enabled, false);
		const bad = resolveSafariSnapshotConfig({ QASE_SAFARI_SNAPSHOT_ENABLED: 'yes' });
		assert.equal(bad.enabled, false);
		assert.equal(bad.invalid.length, 1);
		assert.match(bad.invalid[0], /QASE_SAFARI_SNAPSHOT_ENABLED/);
	});

	test('SAF-DOM-0506: key catalogue, trigger vocabulary and version are pinned', () => {
		assert.equal(SAFARI_SNAPSHOT_ENV_KEYS.length, 10);
		for (const entry of SAFARI_SNAPSHOT_ENV_KEYS) {
			assert.ok(entry.key.startsWith('QASE_SAFARI_SNAPSHOT_'));
			if (entry.key !== 'QASE_SAFARI_SNAPSHOT_TRIGGERS' && entry.key !== 'QASE_SAFARI_SNAPSHOT_ENABLED') {
				assert.ok(Number.isInteger(entry.min), `${entry.key} needs a min`);
				assert.ok(Number.isInteger(entry.max), `${entry.key} needs a max`);
				assert.ok(entry.min <= entry.max);
			}
		}
		assert.equal(SAFARI_SNAPSHOT_TRIGGERS.length, 11);
		assert.equal(DEFAULT_SAFARI_SNAPSHOT_TRIGGERS.length, 5);
		assert.equal(SAFARI_SNAPSHOT_CONFIG_VERSION, '1.0.0');
	});
});
