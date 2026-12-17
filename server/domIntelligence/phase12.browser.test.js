/**
 * DOM Intelligence Phase 12 (#22038) E2E: the central orchestrator wiring,
 * on a real Chromium against a local fixture.
 *
 * Journey: engine-style lifecycle — attach monitor, init, run the REAL
 * layout + a11y capture through the bridges the way the engines call them,
 * phaseCompleted → finish → session.domIntelligence stash → report section
 * markdown/HTML render with real numbers. Also verifies the honest
 * dependency-skip (functional enabled without inspection stays skipped).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { attachDomIntelligenceMonitor } from './domIntelligenceBridge.js';
import { domIntelligenceMarkdown, domIntelligenceHtml } from './reporting.js';
import { attachLayoutMonitor } from '../layout/layoutBridge.js';
import { attachAccessibilityMonitor } from '../accessibility/accessibilityBridge.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const PORT = 3323;
const URL = `http://127.0.0.1:${PORT}/`;

async function startFixture() {
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'Content-Type': 'text/html' });
		res.end(`<!doctype html><html lang="en"><head><title>Phase 12 fixture</title>
		<style>button{position:absolute;left:0;top:0}.b2{left:5px;top:0}</style></head>
		<body><main><h1>Phase 12</h1>
		<button id="a">One</button><button class="b2" id="b">Two</button>
		<img src="/missing.png" alt="">
		<input type="text" name="q">
		</main></body></html>`);
		return;
	});
	await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
	return server;
}

test('browser: orchestrator wiring E2E — bridges → phaseCompleted → finish → report section', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startFixture();
	const session = { id: 'phase12-e2e-1', projectId: 'proj-1', targetUrl: URL, activities: [] };
	const commits = [];
	const runStore = {
		commit: async (s, type, payload) => { commits.push({ type, payload }); return true; },
		addActivity: (s, activity) => { s.activities.push(activity); return activity; },
	};
	const browser = await chromium.launch({ args: ['--no-sandbox'] });
	// The engine's browser bridge is a richer object in production; for this
	// E2E the monitor only needs engine/version + a close hook.
	const browserBridge = { engine: 'chromium', version: 'test', close: async () => { await browser.close(); } };
	const env = {
		QASE_QA_LAYOUT_ANALYSIS: 'true',
		QASE_QA_ACCESSIBILITY_ANALYSIS: 'true',
		// This E2E drives the a11y bridge directly (Phase 07.A double-scan
		// guard defaults to the QA executor path owning scans — turn it off
		// here so the bridge captures, as the orchestrator wiring exercises it).
		QASE_QA_A11Y_EXECUTOR: 'false',
		// Functional ON without inspection → planner must honestly skip it.
		QASE_QA_FUNCTIONAL_TESTS: 'true',
	};
	try {
		const page = await browser.newPage();
		await page.goto(URL, { waitUntil: 'domcontentloaded' });

		const domIntel = attachDomIntelligenceMonitor({ mode: 'qa', session, runStore, browser: browserBridge, env });
		assert.ok(domIntel, 'monitor active with modules on');
		await domIntel.init();

		// The REAL layout + a11y bridges, attached the way the engine does.
		const layoutBridge = attachLayoutMonitor({ enabled: true, session, runStore, browser: browserBridge, env });
		const a11yBridge = attachAccessibilityMonitor({ enabled: true, session, runStore, browser: browserBridge, env });
		domIntel.moduleHook('layout', layoutBridge);
		domIntel.moduleHook('accessibility', a11yBridge);

		const layoutReport = await layoutBridge.captureLayout({ page, url: URL });
		assert.ok(layoutReport, 'layout cycle ran');
		await domIntel.phaseCompleted('layout', layoutReport);

		const a11yReport = await a11yBridge.captureAccessibility({ page, url: URL });
		assert.ok(a11yReport, 'a11y cycle ran');
		await domIntel.phaseCompleted('accessibility', a11yReport);

		const result = await domIntel.finish({});
		assert.ok(result);
		assert.ok(session.domIntelligence, 'stash on session');
		assert.ok(['completed', 'partially completed'].includes(session.domIntelligence.status), `honest overall status: ${session.domIntelligence.status}`);

		const modules = session.domIntelligence.modules;
		const layout = modules.find(m => m.id === 'layout');
		assert.equal(layout.status, 'completed', 'layout module completed');
		const a11y = modules.find(m => m.id === 'accessibility');
		assert.ok(['completed', 'partially completed'].includes(a11y.status), `a11y honest: ${a11y.status}`);
		const functional = modules.find(m => m.id === 'functional');
		assert.equal(functional.status, 'skipped', 'functional honestly skipped (inspection dependency)');
		assert.ok(String(functional.reason).includes('inspection'));

		// Reporting renders with real numbers from the aggregate.
		const md = domIntelligenceMarkdown(session);
		assert.ok(md.includes('## DOM Intelligence Engine'));
		assert.ok(md.includes('CSS & Layout Analysis'));
		assert.ok(md.includes('Accessibility Analysis'));
		assert.ok(md.includes('Functional & Interaction Testing'));
		const html = domIntelligenceHtml(session);
		assert.ok(html.includes('<h2>DOM Intelligence Engine</h2>'));
		assert.ok(html.includes('result-table'));
	} finally {
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('browser: default OFF — monitor null, no stash, sections empty (byte-identical reports)', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startFixture();
	const session = { id: 'phase12-e2e-2', projectId: 'proj-1', targetUrl: URL, activities: [] };
	const browser = await chromium.launch({ args: ['--no-sandbox'] });
	try {
		const monitor = attachDomIntelligenceMonitor({ mode: 'qa', session, browser: { engine: 'chromium' }, env: {} });
		assert.equal(monitor, null, 'no module flags → null monitor');
		assert.equal(session.domIntelligence, undefined);
		assert.equal(domIntelligenceMarkdown(session), '');
		assert.equal(domIntelligenceHtml(session), '');
	} finally {
		await browser.close().catch(() => {});
		await server.close();
	}
});
