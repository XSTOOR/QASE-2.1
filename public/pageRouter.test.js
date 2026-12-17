import assert from 'node:assert/strict';

test('queued matrix routes survive reload and reject unsafe identifiers', () => {
	const route = { name: 'matrix-run', runId: 'matrix-example-123' };
	assert.equal(routeHash(route), '#/matrix-runs/matrix-example-123');
	assert.equal(parsePageRoute(routeHash(route)).runId, route.runId);
	assert.equal(parsePageRoute('#/matrix-runs/../../account').valid, false);
	assert.equal(routeHash({ ...route, runId: '<script>' }), '#/runs');
});
import test from 'node:test';
import { createPageRouter, parsePageRoute, routeHash } from './pageRouter.js';

const runId = '12345678-1234-4234-8234-123456789abc';

test('page routes parse and serialize every supported product page', () => {
	const cases = [
		[{ name: 'runs' }, '#/runs'],
		[{ name: 'new-run' }, '#/runs/new'],
		[{ name: 'account' }, '#/account'],
		[{ name: 'bugs' }, '#/bugs'],
		[{ name: 'run', runId }, `#/runs/${runId}`],
		[{ name: 'results', runId }, `#/runs/${runId}/results`]
	];
	for (const [route, hash] of cases) {
		assert.equal(routeHash(route), hash);
		assert.equal(parsePageRoute(hash).name, route.name);
	}
});

test('invalid and unsafe routes resolve to the runs page', () => {
	for (const hash of ['#/unknown', '#/runs/not-a-run', '#/runs/../../account', '#/runs/new/results']) {
		assert.deepEqual(parsePageRoute(hash), { name: 'runs', canonical: '#/runs', valid: false });
	}
});

test('exec-detail routes: valid uexec id round-trips; unsafe ids rejected (DAE F14 #24694)', () => {
	const executionId = 'uexec-01234567-89ab-4cde-89ab-cdef01234567';
	assert.equal(routeHash({ name: 'exec-detail', executionId }), `#/executions/${executionId}`);
	const parsed = parsePageRoute(`#/executions/${executionId}`);
	assert.equal(parsed.name, 'exec-detail');
	assert.equal(parsed.executionId, executionId);
	assert.equal(parsed.valid, true);
	// Trailing slash canonicalizes.
	assert.equal(parsePageRoute(`#/executions/${executionId}/`).canonical, `#/executions/${executionId}`);
	// Unsafe / malformed ids → runs page, never a route.
	assert.equal(parsePageRoute('#/executions/../../account').valid, false);
	assert.equal(parsePageRoute('#/executions/uexec-not-a-uuid').valid, false);
	assert.equal(parsePageRoute('#/executions/12345678-1234-4234-8234-123456789abc').valid, false, 'bare session id is not an execution id');
	assert.equal(routeHash({ name: 'exec-detail', executionId: '<script>' }), '#/runs');
});

test('router navigation updates the URL and applies one route', async () => {
	const listeners = new Map();
	const applied = [];
	const windowObject = {
		location: { pathname: '/', search: '?studio=mock', hash: '#/runs' },
		history: {
			length: 2,
			state: null,
			pushState(state, _title, url) { this.state = state; windowObject.location.hash = new URL(url, 'https://qase.test').hash; },
			replaceState(state, _title, url) { this.state = state; windowObject.location.hash = new URL(url, 'https://qase.test').hash; },
			back() {}
		},
		addEventListener(type, listener) { listeners.set(type, listener); },
		removeEventListener(type) { listeners.delete(type); }
	};
	const router = createPageRouter({ windowObject, onRoute: route => applied.push(route.name) });
	await router.start({ applyCurrent: false });
	await router.navigate({ name: 'account' });
	assert.equal(windowObject.location.hash, '#/account');
	assert.deepEqual(applied, ['account']);
	assert.equal(windowObject.history.state.qasePushed, true);
	assert.equal(listeners.has('popstate'), true);
	router.stop();
	assert.equal(listeners.size, 0);
});

test('router start gives the landing page a canonical replaceable route', async () => {
	const applied = [];
	const windowObject = {
		location: { pathname: '/', search: '', hash: '' },
		history: {
			state: null,
			pushState() {},
			replaceState(state, _title, url) {
				this.state = state;
				windowObject.location.hash = new URL(url, 'https://qase.test').hash;
			},
			back() {}
		},
		addEventListener() {},
		removeEventListener() {}
	};
	const router = createPageRouter({ windowObject, onRoute: route => applied.push(route.name) });
	await router.start();
	assert.equal(windowObject.location.hash, '#/runs');
	assert.deepEqual(applied, ['runs']);
	assert.equal(windowObject.history.state.qasePushed, false);
});

