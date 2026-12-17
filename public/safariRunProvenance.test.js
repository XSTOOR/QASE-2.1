/**
 * Tests: Safari DOM run provenance (Phase 13 S3, #23582).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	safariPhaseStatuses,
	safariBrowserMetadata,
	SAFARI_PHASE_DISPLAY_STATUSES
} from './safariRunProvenance.js';

function session(overrides = {}) {
	return {
		status: 'completed',
		engine: 'webkit',
		targetUrl: 'https://example.com',
		startedAt: '2026-12-08T10:00:00Z',
		completedAt: '2026-12-08T10:05:00Z',
		id: 'run-1',
		environmentSnapshot: {
			browser: 'Safari', browserCode: 'safari', browserVersion: '26',
			os: 'macOS', osVersion: 'Tahoe',
			browserSupport: { status: 'engine_equivalent', engine: 'webkit', provider: 'local-playwright' }
		},
		runtimeFacts: {
			launchedEngineId: 'webkit', browserVersion: '26.0',
			viewport: { width: 1440, height: 900 }, devicePixelRatio: 2
		},
		hybrid: {
			domIntelligence: {
				executionId: 'DOMEXEC-1',
				modules: [
					{ id: 'inspection', status: 'completed', checks: { total: 10, passed: 10 } },
					{ id: 'accessibility', status: 'partially completed', reason: '2 rules need manual review' },
					{ id: 'functional', status: 'failed', reason: 'link check failure' },
					{ id: 'dynamic', status: 'skipped', reason: 'flag off' },
					{ id: 'runtime', status: 'pending' }
				]
			}
		},
		...overrides
	};
}

test('S3: module statuses project to the 9-state display vocabulary honestly', () => {
	const phases = safariPhaseStatuses(session());
	assert.deepEqual(phases.map(p => p.status), ['Passed', 'Partially Completed', 'Failed', 'Skipped', 'Queued']);
	for (const phase of phases) {
		assert.ok(SAFARI_PHASE_DISPLAY_STATUSES.includes(phase.status), `${phase.status} in vocabulary`);
	}
});

test('S3: completed-with-limitations → Completed with Warnings, not Passed', () => {
	const phases = safariPhaseStatuses(session({
		hybrid: { domIntelligence: { modules: [{ id: 'inspection', status: 'completed', reason: 'some limitations' }] } }
	}));
	assert.equal(phases[0].status, 'Completed with Warnings');
});

test('S3: interrupted run demotes pending/running modules to Cancelled — never Passed', () => {
	const phases = safariPhaseStatuses(session({
		status: 'interrupted',
		hybrid: { domIntelligence: { modules: [
			{ id: 'inspection', status: 'completed' },
			{ id: 'accessibility', status: 'running' },
			{ id: 'dynamic', status: 'pending' }
		] } }
	}));
	assert.deepEqual(phases.map(p => p.status), ['Passed', 'Cancelled', 'Cancelled']);
});

test('S3: no DOM Intelligence data → null (workspace unchanged, no invented rows)', () => {
	assert.equal(safariPhaseStatuses({}), null);
	assert.equal(safariPhaseStatuses({ hybrid: { domIntelligence: { modules: [] } } }), null);
});

test('S3: browser metadata records Safari fields with honest unavailable markers', () => {
	const meta = safariBrowserMetadata(session());
	assert.equal(meta.browserName, 'Safari');
	assert.equal(meta.browserVersion, '26.0');
	assert.equal(meta.webdriverStatus, 'unavailable — engine-equivalent WebKit path');
	assert.equal(meta.safariProvenance, 'Engine-equivalent WebKit (not branded Safari)');
	assert.equal(meta.viewport, '1440×900');
	assert.equal(meta.devicePixelRatio, 2);
});

test('S3: real-Safari sessions state WebDriver provenance, never CDP', () => {
	const meta = safariBrowserMetadata(session({
		environmentSnapshot: {
			browser: 'Safari', browserCode: 'safari', browserVersion: '26',
			os: 'macOS', osVersion: 'Tahoe',
			browserSupport: { status: 'supported', engine: 'webkit', provider: 'safari-webdriver', realSafari: true }
		}
	}));
	assert.match(meta.webdriverStatus, /remote macOS WebDriver endpoint/);
	assert.equal(meta.safariProvenance, 'REAL Safari via WebDriver');
});

test('S3: missing facts display unavailable — never invented', () => {
	const meta = safariBrowserMetadata({ engine: 'webkit' });
	assert.equal(meta.browserVersion, 'unavailable');
	assert.equal(meta.operatingSystem, 'unavailable');
	assert.equal(meta.viewport, 'unavailable');
	assert.equal(meta.devicePixelRatio, 'unavailable');
});

test('S3: Chrome sessions keep their shape — no Safari metadata demanded', () => {
	const meta = safariBrowserMetadata({
		engine: 'chromium',
		environmentSnapshot: { browser: 'Chrome', browserCode: 'chrome', browserVersion: '151', os: 'Windows', osVersion: '11' },
		runtimeFacts: { launchedEngineId: 'chromium', browserVersion: '151.0' }
	});
	assert.equal(meta.browserName, 'Chrome');
	assert.equal(meta.webdriverStatus, null, 'no Safari-specific demand on Chrome');
	assert.equal(meta.safariProvenance, null);
});
