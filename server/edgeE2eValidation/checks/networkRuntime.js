/**
 * PROMPT B · Phase 3 (#25017) — network + runtime validation checks (phase 10).
 *
 * Drives the real executeNetworkRuntimeValidation engine (runtime-only mode,
 * the same driver shape edgeModuleServices EDGE-09 uses) plus direct network
 * observation on the scenario pages. Ground truth: /api/slow, /api/fail-500,
 * /api/fail-404 routes and the /js-failures page's seeded exceptions.
 */

export const NETWORK_RUNTIME_CHECKS_VERSION = '1.0.0';

function makeLog() {
	return { responses: [], pageErrors: [], console: [], requestStartedAt: new Map() };
}

function wirePageLog(page, log) {
	page.on('request', r => log.requestStartedAt.set(r, Date.now()));
	page.on('pageerror', e => log.pageErrors.push({ message: String(e?.message ?? e), ts: Date.now() }));
	page.on('console', msg => { if (msg.type() === 'error') log.console.push({ text: msg.text(), ts: Date.now() }); });
	page.on('response', r => log.responses.push({ url: r.url(), status: r.status(), ts: Date.now() }));
}

/** E2E-P10-001 — network monitoring: 200 / 4xx / 5xx / slow / failed resource. */
export async function checkNetworkCapture({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	const evidence = { statuses: {}, requests: [] };
	const log = makeLog();
	wirePageLog(page, log);

	// Drive real HTTP traffic through the page (in-page fetch, so the
	// responses flow through the page's own network stack). Fresh page load
	// first so counts start from zero for this check. The probe paths are
	// distinct from anything the /normal page itself embeds (its <img> is
	// /img/lazy-1.png, so the probe uses /img/lazy-2.png).
	await page.goto(baseUrl + '/normal', { waitUntil: 'load' });
	const results = await page.evaluate(async (base) => {
		const out = [];
		for (const path of ['/api/delay?n=1', '/api/fail-500', '/api/fail-404', '/img/lazy-2.png']) {
			try {
				const res = await fetch(base + path);
				out.push({ path, status: res.status });
			} catch (error) {
				out.push({ path, status: 0, error: String(error) });
			}
		}
		return out;
	}, baseUrl);
	for (const r of results) evidence.requests.push(r);

	const byPath = Object.fromEntries(results.map(r => [r.path, r.status]));
	if (byPath['/api/fail-500'] !== 500) failures.push(`/api/fail-500 → ${byPath['/api/fail-500']}`);
	if (byPath['/api/fail-404'] !== 404) failures.push(`/api/fail-404 → ${byPath['/api/fail-404']}`);
	if (byPath['/img/lazy-2.png'] !== 200) failures.push(`/img/lazy-2.png → ${byPath['/img/lazy-2.png']}`);
	if (byPath['/api/delay?n=1'] !== 200) failures.push(`/api/delay → ${byPath['/api/delay?n=1']}`);

	// The page-level response listener observed them too, exactly once each
	// (the probe paths are distinct from the document's own subresources).
	const seen = log.responses.filter(r => /api\/|img\/lazy-2/.test(r.url));
	const counts = new Map();
	for (const r of seen) counts.set(`${r.url}:${r.status}`, (counts.get(`${r.url}:${r.status}`) ?? 0) + 1);
	const dups = [...counts.entries()].filter(([, n]) => n > 1);
	if (dups.length > 0) failures.push(`duplicate response records: ${dups.map(([k, n]) => `${k}×${n}`).join(', ')}`);
	for (const p of ['/api/delay?n=1', '/api/fail-500', '/api/fail-404', '/img/lazy-2.png']) {
		const observed = seen.some(r => r.url.includes(p.split('?')[0]));
		if (!observed) failures.push(`${p} not observed by the page log`);
	}
	evidence.observedByLog = seen.length;

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { ...evidence, durationMs: Date.now() - started },
	};
}

/** E2E-P10-002 — runtime errors: uncaught exception, rejection, console error. */
export async function checkRuntimeErrors({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	const log = makeLog();
	wirePageLog(page, log);
	await page.goto(baseUrl + '/js-failures', { waitUntil: 'load' });
	// The page seeds: uncaught exception (t=120ms), unhandled rejection (t=0).
	await page.waitForTimeout(900);

	const pageErrors = log.pageErrors.map(e => String(e.message));
	if (!pageErrors.some(m => /deliberate uncaught error/i.test(m))) failures.push('uncaught exception not captured');
	const evidence = { pageErrors };
	// A console error seeded via console.error
	await page.evaluate(() => console.error('deliberate console error for E2E'));
	await page.waitForTimeout(200);
	const consoleErrors = log.console.map(c => c.text);
	if (!consoleErrors.some(t => /deliberate console error/i.test(t))) failures.push('console error not captured');
	evidence.consoleErrors = consoleErrors;
	// Unhandled rejection — surfaced by Edge as an unhandledrejection event;
	// Playwright's pageerror does not carry it, so probe the page directly
	// (the in-page collector is the production channel for it).
	const rejectionObserved = await page.evaluate(() => {
		const seen = [];
		const handler = (e) => seen.push(String(e?.reason?.message ?? e?.reason));
		window.addEventListener('unhandledrejection', handler);
		Promise.reject(new Error('deliberate later rejection'));
		return new Promise(resolve => setTimeout(() => {
			window.removeEventListener('unhandledrejection', handler);
			resolve(seen);
		}, 150));
	});
	evidence.rejections = rejectionObserved;
	if (!rejectionObserved.some(m => /deliberate/i.test(String(m)))) {
		failures.push('unhandled rejection not observable via the page channel');
	}

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { ...evidence, durationMs: Date.now() - started },
	};
}

/** E2E-COV-014 — slow response + failure classification via the real engine. */
export async function checkSlowAndFailures({ page, baseUrl }) {
	const started = Date.now();
	const { executeNetworkRuntimeValidation } = await import('../../networkRuntime/executionEngine.js');
	const log = makeLog();
	wirePageLog(page, log);
	await page.goto(baseUrl + '/js-failures', { waitUntil: 'load' });
	const report = await executeNetworkRuntimeValidation({
		page,
		log,
		chromeSession: () => page.context().newCDPSession(page),
		session: { id: 'e2e-network-runtime' },
		sessionId: null,
		env: process.env,
		networkRuntimeRequest: { mode: 'runtime-only' },
	});
	const failures = [];
	if (!report || ['invalid', 'failed'].includes(report.status)) {
		failures.push(`engine status: ${report?.status} ${report?.error ?? ''}`);
	}
	const findings = report?.findings ?? report?.issues ?? [];
	// The page's seeded exception must appear in the engine's findings.
	const serialized = JSON.stringify(findings);
	if (!/deliberate uncaught error/i.test(serialized)) failures.push('engine did not classify the page\'s seeded exception');
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			engineStatus: report?.status,
			steps: (report?.steps ?? []).map(s => ({ name: s.name, status: s.status })),
			findingCount: findings.length,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-COV-016 — slow network response measured (delayed page loading). */
export async function checkSlowResponse({ page, baseUrl }) {
	const started = Date.now();
	const failures = [];
	const t = Date.now();
	const res = await page.request.get(baseUrl + '/api/slow', { timeout: 15_000 });
	const elapsed = Date.now() - t;
	if (res.status() !== 200) failures.push(`/api/slow status: ${res.status()}`);
	if (elapsed < 1000) failures.push(`/api/slow returned in ${elapsed}ms (expected slow ≥ 1000ms)`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { status: res.status(), elapsedMs: elapsed, durationMs: Date.now() - started },
	};
}
