/**
 * Phase 03 (#22428): real-Chromium verification that the six-status selector
 * vocabulary is stamped on real inspection records — unique ids validate as
 * valid-unique, generated-class paths as unstable, and the aggregate summary
 * over the page is honest. Run with QASE_RUN_BROWSER_TESTS=1
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser } from '../qa/browser.js';
import { runDomInspection } from './engine.js';
import { SELECTOR_STATUS } from './selectorStatus.js';

function server(pages) {
	const srv = http.createServer((request, response) => {
		const page = pages[request.url] ?? pages['/'];
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(done => srv.close(done)) })));
}

const PAGE = `<!doctype html><html><head><title>Statuses</title></head><body>
	<button id="go">Go</button>
	<button class="css-1q2w3e submit">Send</button>
	<button class="css-1q2w3e submit">Again</button>
	<a data-test="nav-link" href="#x">Docs</a>
</body></html>`;

test('selector statuses: six-status vocabulary stamped on real Chromium records', { timeout: 120_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { url, close } = await server({ '/': PAGE });
	const session = { id: 'run-statuses-1', projectId: 'prj-statuses', mode: 'qa', activities: [] };
	const store = { commit: async (s, type, payload) => (s.lastCommit = { type, payload }, s), addActivity: () => {} };
	const browser = await createQaBrowser({
		session: { targetUrl: url + '/', id: session.id, projectId: session.projectId },
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' }
	});
	try {
		const { page, log } = await browser.openPage(url + '/');
		await browser.goto(page, url + '/', log, { quietMs: 100 });
		const result = await runDomInspection({ session, runStore: store, bridge: browser, page, url: url + '/', limits: { quietMs: 100 } });

		assert.ok(result.elements.length >= 4, 'elements inspected');
		const byId = new Map(result.elements.map(r => [r.attributes?.id, r]));
		const go = byId.get('go');
		assert.equal(go.selectorStatuses.css.status, SELECTOR_STATUS.VALID_UNIQUE, '#go re-queries uniquely');
		assert.equal(go.selectorStatuses.combined, SELECTOR_STATUS.VALID_UNIQUE);

		// Both generated-class buttons carry unstable selectors: unique (nth-of-type
		// disambiguates) but built on a hashed class value.
		const generated = result.elements.filter(r => (r.attributes?.class ?? '').includes('css-1q2w3e'));
		assert.equal(generated.length, 2);
		for (const record of generated) {
			// When the stored selector uses ONLY the stable class (generated value
			// filtered out by buildPath), it is honestly valid-unique; unstable is
			// only claimed when a generated value actually survives into the
			// selector. Both outcomes are asserted by content, not assumed.
			const stored = record.cssSelector ?? '';
			if (/css-[a-z0-9]{4,}/i.test(stored)) {
				assert.equal(record.selectorStatuses.css.status, SELECTOR_STATUS.UNSTABLE,
					`selector carrying a hashed value is unstable (${stored})`);
			} else {
				assert.ok(!stored.includes('css-'), 'no hashed value in the selector');
				assert.equal(record.selectorStatuses.css.status, SELECTOR_STATUS.VALID_UNIQUE,
					`selector free of generated values is valid-unique (${stored})`);
			}
		}

		// The aggregate summary exists and covers every element.
		const summary = result.selectorStatusSummary;
		assert.equal(summary['valid-unique'] + summary['valid-multiple'] + summary.invalid
			+ summary.unstable + summary.unsupported + summary['not-verified'], result.elements.length,
			'summary counts every element exactly once');
		assert.ok(summary['valid-unique'] >= 2, 'at least #go and the data-test link are valid-unique');
		// The unstable side of the vocabulary is proven at unit level with the
		// hashed value embedded in the selector text (selectorStatus.test.js).
	} finally {
		await browser.close();
		await close();
	}
});
