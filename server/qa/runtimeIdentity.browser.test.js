import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { generateEnvironments } from '../environmentCatalog.js';
import { preflightQaRuntime } from '../reviewRuntime.js';
import { createQaState, runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

const surface = generateEnvironments().filter(profile => profile.device === 'Surface Laptop 5');

test('QA report preserves the selection and records the launched runtime independently', { timeout: 90_000 }, async t => {
	let requests = 0;
	const fixture = createServer((request, response) => {
		requests++;
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end('<main><h1>Directory</h1><a href="/about">About</a></main>');
	});
	await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => {
		fixture.closeAllConnections();
		fixture.close(resolve);
	}));
	const targetUrl = 'http://127.0.0.1:' + fixture.address().port;

	async function run(environmentSnapshot) {
		const hybrid = createQaState({ accessMode: 'public' });
		hybrid.followUp = { scenario: { id: 'links', title: 'Check links', unit: 'links', targets: [targetUrl], priority: 1 } };
		const session = { id: randomUUID(), mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop',
			environmentId: environmentSnapshot.envId, environmentSnapshot, hybrid, selectedTests: ['navigation'],
			scopeSelection: ['navigation'], findings: [], messages: [], activities: [], todos: [] };
		let saved;
		const runStore = {
			async commit(s, kind) { if (kind === 'report') saved = JSON.parse(JSON.stringify(s)); },
			async addActivity(s, item) { s.activities.push(item); return item; },
			async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
			async addMessage(s, item) { s.messages.push(item); },
			async setStatus(s, status) { s.status = status; }
		};
		await runQaEngine({ session, runStore, record: {}, settings: qaModelSettings({}, {}),
			env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' },
			artifactStore: { save: () => ({ artifactId: 'fixture-shot' }) }
		});
		assert.ok(saved?.report);
		assert.deepEqual(saved.report.runtimeIdentity, saved.runtimeFacts.identity);
		return saved;
	}

	await t.test('Edge profile override cannot supply the observed browser version', async () => {
		// Use a synthetic historical version so the mismatch holds even with a branded binary installed.
		const profile = { ...surface.find(item => item.browserCode === 'edge'), browserVersion: '99' };
		const saved = await run(profile);
		const identity = saved.report.runtimeIdentity;
		assert.deepEqual(saved.environmentSnapshot, profile);
		assert.equal(identity.status, 'launched');
		assert.equal(identity.selectedProfile.browser, 'Edge');
		assert.equal(identity.selectedProfile.browserVersion, '99');
		assert.equal(identity.engine, 'chromium');
		assert.notEqual(identity.version.split('.')[0], '99');
		assert.equal(identity.version, saved.runtimeFacts.browserVersion);
		assert.equal(identity.browserBrand, null);
		assert.equal(identity.emulationMode, 'emulated');
		assert.match(identity.observedUserAgent, /Edg\/99\./);
		assert.equal(identity.observedUserAgent, identity.userAgentOverride);
		assert.equal(identity.sources.observedUserAgent, 'navigator.userAgent');
	});

	await t.test('Chromium for a Chrome profile reports a version from the launched browser', async () => {
		const saved = await run(surface.find(item => item.browserCode === 'chrome'));
		const identity = saved.report.runtimeIdentity;
		assert.equal(identity.selectedProfile.browser, 'Chrome');
		assert.equal(identity.engine, 'chromium');
		assert.equal(identity.sources.engine, 'playwright.browserType().name()');
		assert.match(identity.version, /^\d+\.\d+\.\d+\.\d+$/);
		assert.equal(identity.sources.version, 'playwright.browser.version()');
	});

	await t.test('an unavailable combination records a reason and earns zero execution credit', async () => {
		const profile = surface.find(item => item.browserCode === 'duckduckgo');
		assert.ok(profile);
		await assert.rejects(preflightQaRuntime({ environment: profile }), { status: 422, message: /NOT SUPPORTED/ });
		// An existing run can still reach execution when its selected runtime is unavailable.
		const before = requests;
		const saved = await run(profile);
		const identity = saved.report.runtimeIdentity;
		assert.equal(identity.status, 'unavailable');
		assert.equal(identity.selectedProfile.browserCode, 'duckduckgo');
		assert.match(identity.reason, /NOT SUPPORTED/);
		for (const field of ['engine', 'version', 'browserBrand', 'emulationMode', 'observedUserAgent']) {
			assert.equal(identity[field], null);
			assert.equal(identity.sources[field], null);
		}
		assert.ok(saved.report.notCovered.includes(identity.reason));
		assert.equal(saved.report.qaEngine.passedCheckCount, 0);
		assert.equal(saved.report.qaEngine.coverage.pages, 0);
		assert.equal(requests, before);
	});
});
