/**
 * PHASE 14 · P14-3 (#25130) — deploymentCompatibility unit tests.
 * All launch-level tests use a FAKE playwright seam: no real browser, and
 * the tests assert the report never FABRICATES launch facts (unit-mode runs
 * must honestly record what was not run). The real-Edge pin lives in
 * deploymentCompatibility.browser.test.js (QASE_RUN_BROWSER_TESTS=1 gated).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { validateEdgeDeploymentCompatibility, EDGE_DEPLOYMENT_COMPATIBILITY_VERSION } from './deploymentCompatibility.js';

const ENV = { QASE_EDGE_ENABLED: 'true' };

function fakePage({ evaluateResult = 'Mozilla/5.0 ... Edg/142.0.0.0', cdpSessionSeam } = {}) {
	return {
		url: () => 'about:blank',
		goto: async () => { },
		close: async () => { },
		screenshot: async () => Buffer.from('89504e470d0a1a0a0000', 'hex'),
		evaluate: async () => evaluateResult,
		context: () => ({ newCDPSession: cdpSessionSeam ?? (async () => fakeCdpSession()) }),
	};
}

function fakeCdpSession({ supported = ['Page', 'DOM'], unsupported = [] } = {}) {
	const calls = [];
	return {
		calls,
		send: async (method) => {
			calls.push(method);
			const domain = method.split('.')[0];
			if (unsupported.includes(domain)) {
				const e = new Error(`'${method}' wasn't found`);
				throw e;
			}
			return {};
		},
		detach: async () => { },
	};
}

function fakeBrowser() {
	const contexts = [];
	return {
		newContext: async () => {
			const page = fakePage();
			const context = {
				newPage: async () => page,
				close: async () => { },
			};
			contexts.push(context);
			return context;
		},
		version: async () => '142.0.3595.94',
		close: async () => { },
	};
}

function fakePlaywright({ launchResult, channelLaunchFails = false } = {}) {
	return {
		chromium: {
			executablePath: ({ channel }) => channel === 'msedge' ? null : '/some/edge',
			launch: async (opts) => {
				if (opts?.channel && channelLaunchFails) throw new Error('channel not available');
				return launchResult ?? fakeBrowser();
			},
		},
	};
}

test('unit-mode: registry probe skipped → honest not-probed, no fabricated launch facts', async () => {
	const report = await validateEdgeDeploymentCompatibility({ env: ENV, registryEntry: false, playwright: null });

	assert.equal(report.version, EDGE_DEPLOYMENT_COMPATIBILITY_VERSION);
	assert.equal(report.edge.available, false);
	assert.equal(report.edge.launch.attempted, false);
	assert.ok(/unit-mode|not available/i.test(report.edge.launch.reason), `reason: ${report.edge.launch.reason}`);
	// Registry: not probed (no seam) — honest, with reason.
	assert.equal(report.edge.registry.status, 'not-probed');
	assert.ok(report.edge.registry.reason);
	// Automation facts are ALL absent — never invented.
	assert.equal(report.edge.automation.contextCreation, null);
	assert.equal(report.edge.automation.navigation, null);
	assert.equal(report.edge.automation.screenshot, null);
	assert.equal(report.edge.automation.cdpCapabilities, null);
	assert.equal(report.edge.automation.scriptExecution, null);
	// Honesty note present.
	assert.match(report.honesty, /honest null-with-reason/i);
	assert.ok(Object.isFrozen(report));
});

test('registry seam present → recorded verbatim; absent registry → honest reason', async () => {
	const present = await validateEdgeDeploymentCompatibility({
		env: ENV,
		registryEntry: async () => ({ status: 'present', executablePath: '/x/msedge', version: '142.0.3595.94' }),
		playwright: null,
	});
	assert.equal(present.edge.registry.status, 'present');
	assert.equal(present.edge.registry.executablePath, '/x/msedge');
	assert.equal(present.edge.registry.version, '142.0.3595.94');
	// No playwright seam → launch not attempted, honestly.
	assert.equal(present.edge.launch.attempted, false);
	assert.match(present.edge.launch.reason, /unit-mode/i);

	const absent = await validateEdgeDeploymentCompatibility({
		env: ENV,
		registryEntry: async () => ({ status: 'absent' }),
	});
	assert.equal(absent.edge.registry.status, 'absent');
	assert.match(absent.edge.registry.reason, /no Edge binary/i);

	const errored = await validateEdgeDeploymentCompatibility({
		env: ENV,
		registryEntry: async () => { throw new Error('probe boom'); },
	});
	assert.equal(errored.edge.registry.status, 'probe-error');
	assert.match(errored.edge.registry.reason, /probe boom/);
});

test('channel resolution recorded honestly when Playwright resolves nothing', async () => {
	const report = await validateEdgeDeploymentCompatibility({
		env: ENV,
		playwright: fakePlaywright(),
		registryEntry: async () => ({ status: 'absent' }),
	});
	assert.equal(report.edge.channelResolution.resolvable, false);
	assert.match(report.edge.channelResolution.reason, /registry executable is the launch path/i);
});

test('fake-launch mode: all automation facts recorded from the seams', async () => {
	const report = await validateEdgeDeploymentCompatibility({
		env: ENV,
		registryEntry: async () => ({ status: 'present', executablePath: '/x/msedge', version: '142.0.3595.94' }),
		playwright: fakePlaywright({ channelLaunchFails: true }),
	});

	assert.equal(report.edge.launch.attempted, true);
	assert.equal(report.edge.launch.ok, true);
	// Channel msedge unresolvable in the fake → executable strategy.
	assert.equal(report.edge.launch.strategy, 'executable-path');
	assert.equal(report.edge.launch.browserVersion, '142.0.3595.94');
	assert.equal(report.edge.available, true);

	const a = report.edge.automation;
	assert.equal(a.contextCreation.ok, true);
	assert.equal(a.navigation.ok, true);
	assert.equal(a.navigation.url, 'about:blank');
	assert.equal(a.screenshot.ok, true);
	assert.equal(a.screenshot.byteLength, 10); // Buffer from the seam — measured, not asserted a priori
	assert.equal(a.screenshot.contentType, 'image/png');
	assert.equal(a.scriptExecution.ok, true);
	assert.equal(a.scriptExecution.userAgentContainsEdg, true);
	assert.equal(a.shutdown.ok, true);
	assert.equal(typeof a.shutdown.orphanProcessCount, 'number');

	// CDP capability detection ran via the default newCDPSession seam.
	assert.ok(a.cdpCapabilities);
	assert.ok(a.cdpCapabilities.domains.Page.enabled === true);
});

test('fake-launch: Edg/ brand check catches Chromium substitution (honesty)', async () => {
	const report = await validateEdgeDeploymentCompatibility({
		env: ENV,
		registryEntry: async () => ({ status: 'present', executablePath: '/x/msedge', version: '151' }),
		playwright: fakePlaywright({ channelLaunchFails: true, launchResult: (() => {
			const b = fakeBrowser();
				// Chromium UA — must be recorded as NOT Edg/.
				b.newContext = async () => {
					const page = fakePage({ evaluateResult: 'Mozilla/5.0 ... Chrome/151.0.0.0' });
					return { newPage: async () => page, close: async () => { } };
				};
				return b;
			})(),
		}),
	});
	assert.equal(report.edge.automation.scriptExecution.userAgentContainsEdg, false);
});

test('launch failure recorded honestly (no ok, no automation facts)', async () => {
	const report = await validateEdgeDeploymentCompatibility({
		env: ENV,
		registryEntry: async () => ({ status: 'present', executablePath: '/x/msedge', version: '142' }),
		playwright: {
			chromium: {
				executablePath: () => null,
				launch: async () => { throw new Error('shared library fail'); },
			},
		},
	});
	assert.equal(report.edge.launch.attempted, true);
	assert.equal(report.edge.launch.ok, false);
	assert.equal(report.edge.available, false);
	assert.match(report.edge.launch.reason, /shared library fail/);
	assert.equal(report.edge.automation.contextCreation, null);
});

test('explicit executable override (QASE_EDGE_EXECUTABLE_PATH) is used without registry', async () => {
	const report = await validateEdgeDeploymentCompatibility({
		env: { ...ENV, QASE_EDGE_EXECUTABLE_PATH: '/override/msedge' },
		playwright: fakePlaywright({ channelLaunchFails: true }),
	});
	assert.equal(report.edge.launch.strategy, 'executable-path');
});

test('launchArgs are recorded verbatim and frozen', async () => {
	const report = await validateEdgeDeploymentCompatibility({
		env: ENV,
		registryEntry: async () => ({ status: 'absent' }),
		launchArgs: ['--no-sandbox', '--disable-dev-shm-usage'],
	});
	assert.deepEqual([...report.launchArgs], ['--no-sandbox', '--disable-dev-shm-usage']);
	assert.throws(() => { report.launchArgs.push('x'); });
});
