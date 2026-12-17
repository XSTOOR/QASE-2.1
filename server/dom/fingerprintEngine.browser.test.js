/**
 * Browser-gated tests for Phase 03 (#22427): fingerprints + selector context
 * against a real Chromium page — the sibling matrix that the old empty
 * siblingCounts map could never distinguish.
 * Run with QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser } from '../qa/browser.js';
import { runDomInspection } from './engine.js';

function server(pages) {
	const srv = http.createServer((request, response) => {
		const page = pages[request.url] ?? pages['/'];
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => srv.close(done)) })));
}

const PAGE = `<!doctype html><html><head><title>Fingerprint Siblings</title></head><body>
<ul id="list">
  <li>Alpha</li><li>Alpha</li><li>Alpha</li><li>Alpha</li><li>Alpha</li>
</ul>
<nav><a href="/x">Link A</a><a href="/y">Link B</a><a href="/z">Link C</a></nav>
<div class="card"><button>One</button></div>
<div class="card"><button>Two</button></div>
<form><input name="q" type="search" placeholder="Search"></form>
</body></html>`;

test('real page: sibling fingerprints distinct, nth-of-type selectors fire, no collisions', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': PAGE });
	const session = { id: 'run-fp-1', projectId: 'prj-fp', mode: 'qa', activities: [] };
	const store = { commit: async (s, type, payload) => (s.lastCommit = { type, payload }, s), addActivity: () => {} };
	const browser = await createQaBrowser({
		session: { targetUrl: url + '/', id: session.id, projectId: session.projectId },
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' }
	});
	try {
		const { page, log } = await browser.openPage(url + '/');
		await browser.goto(page, url + '/', log, { quietMs: 100 });
		const result = await runDomInspection({ session, runStore: store, bridge: browser, page, url: url + '/', limits: { quietMs: 100 } });
		assert.equal(result.status.inspectionStatus, 'completed');

		// Five identical-text list items: fingerprints must distinguish them all.
		const items = result.elements.filter(e => e.tagName === 'li');
		assert.equal(items.length, 5, 'five list items inspected');
		const prints = new Set(items.map(i => i.fingerprint));
		assert.equal(prints.size, 5, `all sibling fingerprints distinct (got ${prints.size})`);
		for (const item of items) assert.match(item.fingerprint, /^[0-9a-f]{32}$/);

		// The old bug: identical structural selectors for same-tag siblings.
		// Now :nth-of-type must fire and make them distinct.
		const sels = items.map(i => i.cssSelector);
		assert.equal(new Set(sels).size, 5, `distinct selectors (${sels.slice(0, 2).join(' | ')} …)`);
		assert.ok(sels.every(s => s.includes(':nth-of-type(')), 'every li selector uses nth-of-type');

		// Duplicate selectors never silently trusted: the validation pass
		// checked them (selectorReliability present).
		for (const item of items) assert.ok(item.selectorReliability, 'reliability attached');

		// No collisions on a healthy page.
		assert.equal(result.fingerprintCollisions.stats.collisions, 0);
		assert.equal(result.fingerprintCollisions.stats.records, result.elements.length);

		// Determinism check needs a second run AFTER the first asserts.
		const second = await runDomInspection({ session, runStore: store, bridge: browser, page, url: url + '/', limits: { quietMs: 100 } });

		// Determinism: a second inspection of the unchanged page yields the
		// same fingerprints — compared by INDEX within the same tag group
		// (tag+text alone is ambiguous for the five identical siblings).
		const groups = new Map();
		const byOrdinal = (result, tag) => {
			const list = result.elements.filter(e => e.tagName === tag).map(e => e.fingerprint);
			return list;
		};
		for (const tag of ['li', 'a', 'button', 'input']) {
			const firsts = byOrdinal(result, tag);
			const seconds = byOrdinal(second, tag);
			assert.equal(firsts.length, seconds.length, `same ${tag} count across inspections`);
			for (let i = 0; i < firsts.length; i++) {
				assert.equal(firsts[i], seconds[i], `deterministic fingerprint for ${tag}[${i}]`);
			}
		}
	} finally {
		await browser.close();
		await close();
	}
});
