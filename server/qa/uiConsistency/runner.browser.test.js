/**
 * UIC-12 (#24554) — real-browser orchestration runner tests.
 *
 * Spins a local fixture site (3 pages sharing a design system, one page
 * with a seeded inconsistency), launches a REAL Chromium, and runs the FULL
 * runUiConsistencyCycle against it with a fake openPage factory wired to
 * the live browser. Verifies: the cycle completes with honest statuses,
 * groups real components, compares real computed styles, evaluates rules,
 * produces defect candidates through the findings funnel (UIC-11), and the
 * honest-refusal contract (fewer than 2 pages).
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1 (pattern: ucb08/xb suites).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { runUiConsistencyCycle } from './runner.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const STYLE = `
	<style>
		* { font-family: 'Segoe UI', sans-serif; box-sizing: border-box; margin: 0; }
		body { padding: 24px; color: #1a1a1a; }
		header { padding: 12px 20px; background: #0a2540; color: #fff; }
		.btn { display: inline-block; padding: 10px 24px; border-radius: 6px; font-size: 14px;
			background: #2563eb; color: #ffffff; border: none; height: 40px; }
		.card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; margin: 12px 0; max-width: 340px; }
		.card h3 { font-size: 16px; margin: 8px 0; }
		footer { margin-top: 32px; padding: 16px; background: #f3f4f6; font-size: 12px; }
	</style>`;

const PAGES = {
	'/a': `${STYLE}
		<header><nav>Brand</nav></header>
		<button class="btn">Get started</button>
		<div class="card"><h3>Card A</h3></div>
		<footer>Footer</footer>`,
	'/b': `${STYLE}
		<header><nav>Brand</nav></header>
		<button class="btn">Learn more</button>
		<div class="card"><h3>Card B</h3></div>
		<footer>Footer</footer>`,
	// Seeded inconsistency: the button on /c has a different radius.
	'/c': `${STYLE}
		<style>.btn { border-radius: 20px; }</style>
		<header><nav>Brand</nav></header>
		<button class="btn">Contact us</button>
		<div class="card"><h3>Card C</h3></div>
		<footer>Footer</footer>`
};

async function startFixture() {
	const server = http.createServer((request, response) => {
		const page = PAGES[request.url.split('?')[0]];
		if (page) { response.writeHead(200, { 'content-type': 'text/html' }); response.end(page); }
		else { response.writeHead(404); response.end('not found'); }
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test('runUiConsistencyCycle: real browser end-to-end with seeded defect', { skip: !RUN_BROWSER_TESTS }, async () => {
	const fixture = await startFixture();
	let browser = null;
	const opened = [];
	try {
		browser = await chromium.launch();
		const context = await browser.newContext();
		const openPage = async (url) => {
			const page = await context.newPage();
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			opened.push(page);
			return { page, log: {} };
		};

		const progressLog = [];
		const report = await runUiConsistencyCycle({
			// Defects require an APPROVED rule (UIC-05 contract: unruled diffs
			// are informational, never defects). Seed one for border-radius.
			session: {
				uiConsistencySelection: undefined, // full scan
				uiConsistencyRules: {
					rules: [{ id: 'r-radius', property: 'border-radius', severity: 'high' }]
				}
			},
			openPage,
			pages: [`${fixture.url}/a`, `${fixture.url}/b`, `${fixture.url}/c`],
			browser: { engine: 'chromium' },
			artifactStore: null,
			onProgress: name => progressLog.push(name)
		});

		// Overall contract
		assert.equal(report.status, 'completed');
		assert.ok(report.summary.pagesConsidered === 3);
		assert.ok(report.summary.groups >= 1, 'component groups formed');

		// Honest statuses recorded
		const identification = report.subcategories.find(s => s.id === 'component-identification');
		assert.ok(identification, 'identification verdict exists');
		assert.equal(identification.status, 'completed');

		// Style comparison ran on real computed styles
		const styleComparison = report.subcategories.find(s => s.id === 'style-comparison');
		assert.ok(styleComparison, 'style comparison verdict exists');
		assert.ok(['completed', 'inconclusive'].includes(styleComparison.status));

		// The seeded border-radius divergence on /c surfaces as a DEFECT
		// candidate through the findings funnel.
		const defects = report.candidates.filter(c => c?.data?.uic?.kind === 'defect');
		assert.ok(defects.length >= 1, `seeded defect detected (got ${defects.length})`);
		const radiusDefect = defects.find(c => /border-radius/.test(String(c.title)) || /border-radius/.test(String(c.actual)));
		assert.ok(radiusDefect, 'border-radius defect among candidates');
		assert.ok(radiusDefect.severity === 'high' || radiusDefect.severity === 'medium', 'real severity, not info');
		assert.match(radiusDefect.actual, /20px|6px/); // real computed values

		// Progress callbacks fired (live progress contract)
		assert.ok(progressLog.some(p => /identifying components/i.test(p)));
		assert.ok(progressLog.some(p => /comparing styles/i.test(p)));

		// Dashboard-compat shape: steps carry id/status/note
		for (const step of report.steps) {
			assert.ok(step.id && step.status, 'step shape');
			assert.ok(typeof step.note === 'string');
		}
	} finally {
		for (const page of opened) await page.close().catch(() => {});
		if (browser) await browser.close().catch(() => {});
		await new Promise(resolve => fixture.server.close(resolve));
	}
});

test('runUiConsistencyCycle: honest refusal with fewer than 2 pages', async () => {
	const report = await runUiConsistencyCycle({
		session: {},
		openPage: async () => { throw new Error('should never be called'); },
		pages: ['https://single.example/']
	});
	assert.equal(report.status, 'refused');
	assert.match(report.reason, /at least 2 mapped pages/);
	assert.deepEqual(report.candidates, []);
	assert.equal(report.summary.subcategories, 0);
});

test('runUiConsistencyCycle: garbage page list never crashes', async () => {
	const report = await runUiConsistencyCycle({
		session: {},
		openPage: async () => { throw new Error('no'); },
		pages: null
	});
	assert.equal(report.status, 'refused');
});
