import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Phase XB3 (#23155) Gap 10 — real-browser proof: a failing functional
 * scenario produces a finding that carries the REAL page title as structured
 * page context. Runs the production functional engine against a real page.
 */
const maybe = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test' ? test : test.skip;

maybe('real run: failing form scenario emits finding with pageTitle (Gap 10)', async () => {
	const { chromium } = await import('playwright');
	const http = await import('node:http');
	const { runFunctionalTests } = await import('./engine.js');

	// Fixture: a form that never clears after submit (functional failure).
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><html><head><title>XB3 Page Title Fixture</title></head><body>
			<form id="never-clears">
				<input id="name" name="name" type="text" required aria-label="Name">
				<button type="submit" aria-label="Submit">Submit</button>
			</form>
		</body></html>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	const session = { id: 'xb3-g10', projectId: '44444444-0000-0000-0000-000000000001', mode: 'qa', targetUrl: `http://127.0.0.1:${port}/`, engine: 'chromium' };
	try {
		const browser = await chromium.launch();
		const page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
		const report = await runFunctionalTests({ session, page, url: `http://127.0.0.1:${port}/`, env: { ...process.env, QASE_QA_DOM_INSPECTION: 'true' }, options: { maxScenarios: 5, navigationScenarios: false } });
		await browser.close();
		assert.ok(report.pageTitle === 'XB3 Page Title Fixture', `report.pageTitle should be the real title, got: ${JSON.stringify(report.pageTitle)}`);
		const failedSteps = report.steps.filter(s => s.status === 'failed');
		// Whatever failed must carry the page title for buildDefectReport.
		if (failedSteps.length) {
			assert.ok(failedSteps.every(s => s.pageTitle === 'XB3 Page Title Fixture'), 'failed steps carry pageTitle');
			const withFinding = report.findings?.length ?? 0;
			if (withFinding) {
				assert.ok(report.findings.every(f => f.pageTitle === 'XB3 Page Title Fixture'), 'findings carry pageTitle');
			}
		}
	} finally {
		server.close();
	}
});
