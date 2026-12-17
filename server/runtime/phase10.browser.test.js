/**
 * DOM Intelligence Phase 10 C — real-browser test matrices A–G (§20).
 * Gated on QASE_RUN_BROWSER_TESTS=1 like all other browser suites.
 *
 * Uses raw chromium.launch() with the EXACT per-page listener set
 * qa/browser.js openPage wires, then feeds the resulting log into the real
 * collector/engine — verifying the log-shape contract the bridge depends
 * on. Every recorded result comes from an actual run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureServer } from './fixtures.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';
const ORIGIN = `http://127.0.0.1:${process.env.QASE_RUNTIME_FIXTURE_PORT ?? 3317}`;

/** Wires openPage's exact listener set (qa/browser.js) on a page. */
function wirePageLog(page) {
	const log = { console: [], pageErrors: [], failedRequests: [], responses: [], dialogs: [], websockets: [], mainResponse: undefined };
	const push = (list, item) => { if (list.length < 400) list.push(item); };
	page.on('console', message => {
		if (['error', 'warning'].includes(message.type())) push(log.console, { type: message.type(), text: message.text().slice(0, 1000), location: message.location()?.url, ts: Date.now() });
	});
	page.on('pageerror', error => push(log.pageErrors, { message: String(error?.message ?? error).slice(0, 1000), stack: String(error?.stack ?? '').slice(0, 2000), ts: Date.now() }));
	page.on('requestfailed', request => {
		const failure = request.failure()?.errorText ?? 'failed';
		if (failure.includes('ERR_BLOCKED_BY_CLIENT') || failure.includes('NS_ERROR_ABORT') || /blocked/i.test(failure)) return;
		push(log.failedRequests, { url: request.url(), method: request.method(), resourceType: request.resourceType(), failure, ts: Date.now() });
	});
	page.on('response', response => {
		const request = response.request();
		push(log.responses, { url: response.url(), status: response.status(), method: request.method(), resourceType: request.resourceType(), ts: Date.now() });
	});
	return log;
}

test('matrix A+B+C: success/failed/expected-401/403/422/console-error/warning/rejection channels', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 60000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-matrix`, { waitUntil: 'domcontentloaded' });
		// B matrix: expected 401 — click the negative-test button so the
		// protected endpoint actually fires.
		await page.click('#negative');
		// C matrix: rejections fire on load.
		await page.waitForTimeout(600);
		const { runRuntimeDiagnostics } = await import('./engine.js');
		const session = { runId: 'p10-ab', currentStepId: 's1', browserSessionId: 'b1' };
		const report = await runRuntimeDiagnostics({ session, log });

		const kinds = report.records.map(r => r.kind);
		// C: rejection channels. Chromium fires unhandled rejections as bare
		// pageerror events with NO marker — the honest result on Chromium is
		// runtime-exception; the 'unhandled-rejection' kind covers engines
		// that surface the marker (unit-tested).
		assert.ok(kinds.includes('runtime-exception'), `pageerror recorded (${kinds.join(',')})`);
		// B: expected 401 (informational — never auto-bug).
		const protected401 = report.records.find(r => r.status === 401 && /api\/protected/.test(r.url ?? ''));
		assert.ok(protected401, '401 on /api/protected recorded');
		assert.equal(protected401.informational, true, 'expected 401 stays informational');
		// C: console error + warning collected.
		assert.ok(kinds.includes('console-error'), 'console-error collected');
		assert.ok(kinds.includes('console-warning'), 'console-warning collected');
		// D: missing resource 404s recorded as resource-load failures.
		assert.ok(report.records.some(r => r.status === 404 && /missing\.(css|js|png)/.test(r.url ?? '')), 'missing resource 404s recorded');
		// Lifecycle stamped on request-shaped records.
		assert.ok(report.records.every(r => r.kind.startsWith('console') || r.kind === 'runtime-exception'
			|| r.kind === 'unhandled-rejection' || r.requestLifecycle != null), 'request records carry lifecycle');
		// Monitoring session on the report.
		assert.ok(report.monitoringSession?.monitoringSessionId);
		assert.equal(report.monitoringSession.runId, 'p10-ab');
	} finally {
		await browser.close();
		await server.close();
	}
});

test('matrix A: repeated failures + repeated slow aggregate as verification-only', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 60000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-repeat`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(2000);
		const { runRuntimeDiagnostics } = await import('./engine.js');
		const report = await runRuntimeDiagnostics({ session: { runId: 'p10-repeat' }, log });
		assert.ok(report.summary.repeatedFailures >= 1, `repeated failures flagged (${report.summary.repeatedFailures})`);
		const repeat = report.repeats.find(r => r.kind === 'repeated-failure');
		assert.ok(repeat, 'repeated-failure entry present');
		assert.equal(repeat.verificationOnly, true, 'repeat is verification-only');
		assert.ok(repeat.count >= 3, `repeat count >= 3 (${repeat.count})`);
		// Repeats THEMSELVES never create findings — any finding candidate
		// here comes from a real correlation (console error + failed
		// response), not from repetition counting.
		const repeatUrls = new Set(report.repeats.map(r => r.url));
		for (const candidate of report.findings) {
			assert.ok(!repeatUrls.has(candidate.evidence?.url) || report.correlations.some(c => c.failed && c.url === candidate.evidence?.url),
				'finding candidates from repeats require a failed correlation');
		}
	} finally {
		await browser.close();
		await server.close();
	}
});

test('matrix E: interaction correlation with confidence; async completion after interaction', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 90000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-matrix`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(300);
		const interactions = [];
		const interact = async (selector, interactionId) => {
			const ts = Date.now();
			await page.click(selector);
			interactions.push({ ts, stepId: 's2', interactionId, action: 'click', selector });
		};
		await interact('#submit', 'i1'); // 500 + console error → correlation
		await page.waitForTimeout(600);
		await interact('#async-after', 'i2'); // completes 1200ms + 1500ms after the click
		await page.waitForTimeout(3200);

		const { runRuntimeDiagnostics } = await import('./engine.js');
		const report = await runRuntimeDiagnostics({
			session: { runId: 'p10-e', currentStepId: 's2', browserSessionId: 'bE' },
			log, interactions,
		});
		// E: correlations exist and carry confidence.
		assert.ok(report.correlations.length >= 1, `correlations present (${report.correlations.length})`);
		assert.ok(report.correlations.every(c => c.confidence), 'every correlation carries confidence');
		// E: async request completing after the interaction IS correlated (5s window).
		const asyncCorr = report.correlations.find(c => /api\/delayed/.test(c.url ?? ''));
		assert.ok(asyncCorr, `async-after-interaction correlated (${JSON.stringify(report.correlations.map(c => c.url))})`);
		// E: submit 500 correlated with the console error.
		assert.ok(report.correlations.some(c => c.failed && /api\/fail/.test(c.url ?? '')), 'failed submit correlated');
	} finally {
		await browser.close();
		await server.close();
	}
});

test('matrix E: multi-tab isolation — second tab events never claim the first tab step', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 60000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const context = await browser.newContext();
	const pageA = await context.newPage();
	const pageB = await context.newPage();
	try {
		const logA = wirePageLog(pageA);
		const logB = wirePageLog(pageB);
		await pageA.goto(`${ORIGIN}/phase10-matrix`, { waitUntil: 'domcontentloaded' });
		await pageA.waitForTimeout(300);
		await pageB.goto(`${ORIGIN}/phase10-repeat`, { waitUntil: 'domcontentloaded' });
		await pageB.waitForTimeout(1500);
		await pageA.click('#submit');
		await pageA.waitForTimeout(600);

		const { runRuntimeDiagnostics } = await import('./engine.js');
		// Engine A sees only tab A's log: tab B's repeats are invisible.
		const reportA = await runRuntimeDiagnostics({
			session: { runId: 'p10-tab-a', currentStepId: 'sA', browserSessionId: 'sessionA' },
			log: logA, interactions: [],
		});
		assert.ok(!reportA.records.some(r => /repeat-fail/.test(r.url ?? '')), 'tab B failures never land on tab A report');
		assert.ok(reportA.records.some(r => /api\/fail/.test(r.url ?? '')), 'tab A failure present on tab A report');
		const reportB = await runRuntimeDiagnostics({ session: { runId: 'p10-tab-b' }, log: logB });
		assert.ok(reportB.records.some(r => /repeat-fail/.test(r.url ?? '')), 'tab B repeats present on tab B report');
	} finally {
		await browser.close();
		await server.close();
	}
});

test('matrix F: secrets masked across console, query params, stacks, whole report', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 60000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-secret`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(1500);
		const { runRuntimeDiagnostics } = await import('./engine.js');
		const report = await runRuntimeDiagnostics({ session: { runId: 'p10-sec' }, log });
		const blob = JSON.stringify(report);
		for (const secret of ['hunter2topsecret', 'sk-live-abcdef1234567890', 'sk-abc123def456ghi789', 'deadbeefdeadbeef', 'zt98765secret']) {
			assert.ok(!blob.includes(secret), `secret masked: ${secret.slice(0, 8)}…`);
		}
		assert.ok(blob.includes('••••••••'), 'mask marker present');
		// Authorization: Bearer value masked but the prefix retained.
		assert.ok(!blob.includes('Bearer sk-live'), 'bearer value masked');
	} finally {
		await browser.close();
		await server.close();
	}
});

test('matrix G: expected 403 + validation 422 stay informational (false-positive prevention)', { skip: !RUN_BROWSER ? 'browser tests gated' : false, timeout: 60000 }, async () => {
	const server = await startFixtureServer();
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		const log = wirePageLog(page);
		await page.goto(`${ORIGIN}/phase10-matrix`, { waitUntil: 'domcontentloaded' });
		await page.waitForTimeout(300);
		await page.click('#forbidden');
		await page.click('#validation');
		await page.waitForTimeout(800);
		const { runRuntimeDiagnostics } = await import('./engine.js');
		const report = await runRuntimeDiagnostics({ session: { runId: 'p10-g' }, log });
		const forbidden = report.records.find(r => r.status === 403 && /api\/forbidden/.test(r.url ?? ''));
		const validation = report.records.find(r => r.status === 422 && /api\/validate/.test(r.url ?? ''));
		assert.ok(forbidden, '403 recorded');
		assert.ok(validation, '422 recorded');
		// xhr/fetch 4xx classify informational unless impact is proven. No
		// finding candidates from expected failures alone — a candidate may
		// only exist when a real correlation (console error + failed
		// response) carries it, never the status by itself.
		assert.equal(forbidden.informational, true, 'expected 403 informational');
		assert.equal(validation.informational, true, 'validation 422 informational');
		const findingUrls = report.findings.map(f => f.evidence?.url).filter(Boolean);
		assert.ok(findingUrls.length === 0 || findingUrls.every(u => !/api\/(forbidden|validate)/.test(u)),
			`expected 403/422 never auto-findings (got ${findingUrls.join(',')})`);
	} finally {
		await browser.close();
		await server.close();
	}
});
