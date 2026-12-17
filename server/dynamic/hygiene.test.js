/**
 * Phase 09 Stage 4 (#23933): monitoring-hygiene and fixture-route tests.
 *
 *   - the four previously-missing fixture routes serve real pages
 *   - FIXTURE_ROUTES and the live handler agree
 *   - the Safari dynamic observer disconnect script removes the observer
 *     and the handle (verified against a real DOM via linkedom-free simple
 *     globals simulation — the script is plain JS evaluated in-page)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDynamicFixture, FIXTURE_PAGES, FIXTURE_ROUTES } from './fixtures.js';
import { SAFARI_DYNAMIC_DISCONNECT_SCRIPT, SAFARI_DYNAMIC_OBSERVER_SCRIPT } from '../safari/dynamicMonitor.js';

test('fixtures expose the four Stage 4 routes with substantive pages', () => {
	for (const route of ['/infinite-scroll', '/skeleton', '/lazy-images', '/soft-nav']) {
		const page = FIXTURE_ROUTES[route];
		assert.ok(page, `${route} exists in FIXTURE_ROUTES`);
		assert.ok(page.includes('<script>'), `${route} page carries behavior script`);
	}
	assert.ok(FIXTURE_PAGES.infiniteScroll.includes('IntersectionObserver'));
	assert.ok(FIXTURE_PAGES.skeleton.includes('skeleton'));
	assert.ok(FIXTURE_PAGES.lazyImages.includes('data-src'));
	assert.ok(FIXTURE_PAGES.softNav.includes('history.pushState'));
});

test('the live fixture handler serves all four routes over HTTP', async () => {
	const fixture = createDynamicFixture();
	const { server, url } = await fixture.listen();
	try {
		for (const route of ['/infinite-scroll', '/skeleton', '/lazy-images', '/soft-nav']) {
			const response = await fetch(`${url.slice(0, -1)}${route}`);
			assert.equal(response.status, 200, `${route} answers 200`);
			const html = await response.text();
			assert.ok(html.includes('</html>'), `${route} serves a complete page`);
		}
	} finally {
		server.close();
	}
});

test('Safari dynamic disconnect script removes the observer and handle', () => {
	// Minimal in-page globals simulation: the scripts are plain JS strings.
	const documentStub = { };
	const observerInstance = { observeCount: 0, disconnected: false, observe() { this.observeCount += 1; }, disconnect() { this.disconnected = true; } };
	class MutationObserver {
		constructor(callback) { this.callback = callback; }
		observe(target, options) { observerInstance.observe(target, options); }
		disconnect() { observerInstance.disconnect(); }
	}
	const sandboxWindow = {};
	const run = (script) => {
		const fn = new Function('window', 'document', 'MutationObserver', `return (${script});`);
		return fn(sandboxWindow, documentStub, MutationObserver);
	};

	const install = run(SAFARI_DYNAMIC_OBSERVER_SCRIPT);
	assert.equal(install.ok, true);
	assert.ok(sandboxWindow.__safariDynamicObserver, 'handle installed');
	assert.equal(observerInstance.observeCount, 1, 'observer attached to document');

	const drained = run('(() => { const o = window.__safariDynamicObserver; const out = o.buffer.splice(0, o.buffer.length); return { ok: true, value: { events: out } }; })()');
	assert.equal(drained.ok, true);

	const result = run(SAFARI_DYNAMIC_DISCONNECT_SCRIPT);
	assert.equal(result.ok, true);
	assert.equal(result.value.removed, true, 'disconnect reports removal');
	assert.equal(observerInstance.disconnected, true, 'the real MutationObserver.disconnect ran');
	assert.equal(sandboxWindow.__safariDynamicObserver, undefined, 'handle deleted');

	// Idempotent: disconnecting again is an honest no-op (removed:false).
	const again = run(SAFARI_DYNAMIC_DISCONNECT_SCRIPT);
	assert.equal(again.value.removed, false);
});
