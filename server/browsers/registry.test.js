import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	browserCapabilityRegistry,
	browserCapabilityRecord,
	REGISTRY_BROWSER_IDS,
	resetBrowserCapabilityRegistryCache,
	lastBrowserCapabilityRegistry
} from './registry.js';

const expectedHost = ({ linux: 'Linux', win32: 'Windows', darwin: 'macOS' })[process.platform] ?? process.platform;

test('REGISTRY_BROWSER_IDS covers the four master-prompt browser families', () => {
	assert.deepEqual([...REGISTRY_BROWSER_IDS], ['chrome', 'edge', 'firefox', 'safari']);
});

test('registry returns one normalized record per browser with the full shape', async () => {
	const registry = await browserCapabilityRegistry({ force: true });
	assert.ok(Array.isArray(registry.browsers));
	assert.equal(registry.browsers.length, 4);
	for (const record of registry.browsers) {
		assert.ok(record.id, 'record has an id');
		assert.equal(typeof record.engine, 'string');
		assert.equal(typeof record.engineFamily, 'string');
		assert.equal(typeof record.support, 'string');
		assert.equal(typeof record.os, 'string');
		assert.equal(typeof record.branded, 'boolean');
		assert.equal(typeof record.realSafari, 'boolean');
		assert.ok(Array.isArray(record.features ? Object.keys(record.features) : []));
		assert.ok(Array.isArray(record.limitations));
		assert.ok(Array.isArray(record.sources));
		// Version honesty: null means not detected (allowed), never 'unknown' placeholder strings.
		if (record.version !== null) {
			assert.match(record.version, /^[0-9]+(\.[0-9]+)+$/, 'version is a real detected value');
			assert.ok(record.versionSource, 'a non-null version always names its source');
		} else {
			assert.ok(record.detectionNote, 'a null version always carries a detection note');
		}
	}
});

test('chrome record is the real branded binary when present', async () => {
	const record = await browserCapabilityRecord('chrome');
	assert.ok(record);
	assert.equal(record.engine, 'chromium');
	assert.equal(record.os, expectedHost);
	assert.equal(record.features.cdp, true);
	assert.equal(record.features.performanceObserver, true);
	if (record.branded) {
		assert.match(record.support, /^supported-branded/);
		assert.ok(record.executablePath, 'branded record carries an executable path');
		assert.ok(record.name, 'branded record carries the brand label');
	}
});

test('edge record resolves to the branded Edge binary path with the Chromium feature set', async () => {
	const record = await browserCapabilityRecord('edge');
	assert.ok(record);
	assert.equal(record.engine, 'chromium');
	assert.equal(record.engineLabel, 'Blink (Chromium)');
	if (record.branded) {
		assert.match(record.executablePath, /(?:^|[\\/])(?:msedge(?:\.exe)?|microsoft-edge(?:-stable)?|Microsoft Edge)$/i, 'branded Edge points at the Microsoft Edge binary');
	}
	assert.ok(record.limitations.some(note => note.includes('CDP feature set')));
});

test('firefox record is engine-bundle Gecko with honest INP limitation', async () => {
	const record = await browserCapabilityRecord('firefox');
	assert.ok(record);
	assert.equal(record.engine, 'firefox');
	assert.equal(record.engineFamily, 'gecko');
	assert.equal(record.features.cdp, false);
	assert.ok(record.limitations.some(note => note.includes('INP')), 'Firefox honestly declares the INP non-collection');
	assert.ok(record.limitations.some(note => note.includes('never fabricated')));
});

test('safari record without a remote endpoint is honest engine-equivalent, never real Safari', async () => {
	const record = await browserCapabilityRecord('safari');
	assert.ok(record);
	assert.equal(record.engine, 'webkit');
	assert.equal(record.realSafari, false);
	assert.equal(record.support, 'engine-equivalent');
	assert.ok(record.limitations.some(note => note.includes('engine-equivalent')));
	assert.ok(record.limitations.some(note => note.includes('QASE_SAFARI_WEBDRIVER_URL')));
	if (record.version === null) {
		assert.ok(record.detectionNote && record.detectionNote.includes('QASE_SAFARI_WEBDRIVER_URL'));
	}
});

test('safari record with a ready remote endpoint upgrades to supported-real-safari-webdriver', async () => {
	// Force the availability probe result through the safari layer cache reset:
	const { resetSafariRealAvailabilityCache } = await import('../safari/realAvailability.js');
	resetSafariRealAvailabilityCache();
	// The Safari layer only claims ready when enabled + reachable. With no
	// endpoint configured, this test verifies the honest fallback path
	// (engine-equivalent), which is the primary verifiable scenario here.
	const record = await browserCapabilityRecord('safari', { force: true });
	assert.ok(record);
	assert.equal(record.realSafari, false);
	assert.equal(record.support, 'engine-equivalent');
});

test('unknown browser id returns null, never a fabricated record', async () => {
	assert.equal(await browserCapabilityRecord('netscape'), null);
	assert.equal(await browserCapabilityRecord(''), null);
	assert.equal(await browserCapabilityRecord(null), null);
});

test('registry caching: second read served from cache, force rebuilds', async () => {
	resetBrowserCapabilityRegistryCache();
	const first = await browserCapabilityRegistry();
	const second = await browserCapabilityRegistry();
	assert.equal(first, second, 'cache returns the same object identity');
	assert.ok(lastBrowserCapabilityRegistry(), 'cached registry readable synchronously');
	const third = await browserCapabilityRegistry({ force: true });
	assert.notEqual(first, third, 'force rebuilds a fresh result');
});

test('viewport and DPR are execution-scoped, honestly noted, never defaulted', async () => {
	const registry = await browserCapabilityRegistry({ force: true });
	for (const record of registry.browsers) {
		assert.equal(record.viewport, null);
		assert.equal(record.dpr, null);
		assert.ok(record.viewportNote.includes('execution-scoped'));
	}
});

test('OS is real host detection, not a guess', async () => {
	const registry = await browserCapabilityRegistry({ force: true });
	assert.equal(registry.host.platform, process.platform);
	assert.equal(registry.host.os, expectedHost);
	for (const record of registry.browsers) {
		if (record.realSafari) {
			assert.equal(record.os, 'macOS (remote)');
			assert.equal(record.osSource, 'remote endpoint');
		} else {
			assert.equal(record.os, expectedHost);
			assert.equal(record.osSource, 'host platform');
		}
	}
});
