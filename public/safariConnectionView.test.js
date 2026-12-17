import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafariConnectionView, safariBadgeFor } from './safariConnectionView.js';

/** Minimal fake-DOM sufficient for the view's createElement usage. */
function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, className: '', textContent: '', hidden: false, disabled: false,
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		append(...items) { this.children.push(...items); },
		replaceChildren(...items) { this.children = []; this.append(...items); }
	});
	return { createElement: make };
}

function makeElements(doc) {
	const el = () => doc.createElement('div');
	return {
		badge: el(), title: el(), detail: el(), health: el(), sessions: el(),
		connect: el(), disconnect: el(), refresh: el()
	};
}

function makeHarness({ statusPayload = {}, sessions = [], role = 'developer', apiImpl } = {}) {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const calls = { api: [] };
	const view = createSafariConnectionView({
		documentRef: doc, elements,
		api: async (path, options) => {
			calls.api.push({ path, options });
			if (apiImpl) return apiImpl(path, options, calls);
			if (path === '/safari/status') return statusPayload;
			if (path === '/safari/sessions') return { sessions };
			return {};
		},
		toast: (message, kind) => { calls.toasted = { message, kind }; },
		fail: error => { calls.failed = error; },
		role: () => role
	});
	return { view, elements, calls, doc };
}

const LINUX_UNCONFIGURED = {
	status: 'environment_not_available',
	platform: 'linux',
	nativeExecutionPossible: false,
	endpointConfigured: false,
	health: { status: 'initializing', consecutiveFailures: 0 }
};

test('badge vocabulary: Linux host without endpoint maps to Host Unavailable, never fake success', async () => {
	const { view, elements } = makeHarness({ statusPayload: LINUX_UNCONFIGURED });
	await view.load();
	assert.equal(elements.badge.textContent, 'Host Unavailable');
	assert.equal(elements.badge.dataset.tone, 'gap');
	assert.match(elements.title.textContent, /Safari: Host Unavailable/);
	assert.match(elements.detail.textContent, /remote macOS safaridriver/);
});

test('badge vocabulary: driver-down with endpoint → Driver Unavailable', async () => {
	const { view, elements } = makeHarness({
		statusPayload: { status: 'webdriver_not_available', nativeExecutionPossible: false, endpointConfigured: true, health: { status: 'failed' } }
	});
	await view.load();
	assert.equal(elements.badge.textContent, 'Driver Unavailable');
});

test('badge vocabulary: initialized layer without endpoint → Not Configured', async () => {
	const { view, elements } = makeHarness({
		statusPayload: { status: 'initialized', endpointConfigured: false, health: { status: 'initializing' } }
	});
	await view.load();
	assert.equal(elements.badge.textContent, 'Not Configured');
});

test('badge vocabulary: ready connection → Connected', async () => {
	const { view, elements } = makeHarness({
		statusPayload: { status: 'ready_for_next_phase', health: { status: 'connected' } }
	});
	await view.load();
	assert.equal(elements.badge.textContent, 'Connected');
});

test('connect with honest environment_not_available shows failure toast and badge, never fake success', async () => {
	const { view, elements, calls } = makeHarness({
		statusPayload: LINUX_UNCONFIGURED,
		apiImpl: async (path, _options, calls) => {
			calls.api.push({ path });
			if (path === '/safari/connect') return { status: 'environment_not_available', reason: 'not configured on this host' };
			if (path === '/safari/status') return LINUX_UNCONFIGURED;
			return { sessions: [] };
		}
	});
	await view.connect();
	assert.equal(calls.toasted.kind, 'bad');
	assert.match(calls.toasted.message, /environment_not_available/);
	assert.equal(elements.badge.textContent, 'Host Unavailable'); // reloaded from status
});

test('sessions render real identity fields only — no invented values', async () => {
	const sessions = [{
		sessionId: 'saf-abc123', browserName: 'Safari', browserVersion: '17.4',
		platformName: 'macOS', os: 'macOS 14.4', startedAt: '2026-12-08T10:00:00.000Z'
	}];
	const { view, elements } = makeHarness({ statusPayload: LINUX_UNCONFIGURED, sessions });
	await view.load();
	assert.equal(elements.sessions.children.length, 1);
	assert.match(elements.sessions.children[0].textContent, /saf-abc123/);
	assert.match(elements.sessions.children[0].textContent, /Safari 17\.4/);
	assert.match(elements.sessions.children[0].textContent, /macOS 14\.4/);
});

test('no sessions renders the honest empty state', async () => {
	const { view, elements } = makeHarness({ statusPayload: LINUX_UNCONFIGURED, sessions: [] });
	await view.load();
	assert.equal(elements.sessions.children.length, 1);
	assert.match(elements.sessions.children[0].textContent, /No live Safari sessions/);
});

test('health chip renders degraded state with consecutive failures', async () => {
	const { view, elements } = makeHarness({
		statusPayload: { ...LINUX_UNCONFIGURED, health: { status: 'degraded', consecutiveFailures: 2, lastResponseTimeMs: 140 } }
	});
	await view.load();
	assert.equal(elements.health.hidden, false);
	const text = JSON.stringify(elements.health.children);
	assert.match(text, /Degraded/);
	assert.match(text, /140ms last response/);
	assert.match(text, /2 consecutive failure/);
});

test('no health data hides the health row', async () => {
	const { view, elements } = makeHarness({ statusPayload: { status: 'initialized' } });
	await view.load();
	assert.equal(elements.health.hidden, true);
});

test('safariBadgeFor pure function covers the full Prompt 02 badge vocabulary', () => {
	const cases = [
		[{ status: 'ready_for_next_phase' }, 'Connected'],
		[{ status: 'connection_failed' }, 'Connection Failed'],
		[{ status: 'environment_not_available', nativeExecutionPossible: false }, 'Host Unavailable'],
		[{ status: 'environment_not_available', nativeExecutionPossible: true }, 'Safari Unavailable'],
		[{ status: 'webdriver_not_available', endpointConfigured: true }, 'Driver Unavailable'],
		[{ status: 'webdriver_not_available', endpointConfigured: false }, 'Not Configured'],
		[{ status: 'browser_not_installed', endpointConfigured: false }, 'Not Configured'],
		[{ status: 'connecting' }, 'Connecting'],
		[{ status: 'initialized', health: { status: 'connected' } }, 'Connected'],
		[{ status: 'initialized', health: { status: 'initializing' } }, 'Not Configured'],
		[{ status: 'initialized', health: { status: 'terminated' } }, 'Disconnected']
	];
	for (const [input, expected] of cases) {
		assert.equal(safariBadgeFor(input), expected, JSON.stringify(input));
	}
});

test('bind wires connect/disconnect/refresh buttons', () => {
	const { view, elements } = makeHarness({});
	view.bind();
	assert.equal(typeof elements.connect.listeners.click, 'function');
	assert.equal(typeof elements.disconnect.listeners.click, 'function');
	assert.equal(typeof elements.refresh.listeners.click, 'function');
});
