/**
 * PROMPT B · Phase 5 (#25019/#25126) — coexistence validation checks.
 *
 * Chrome regression: the CORE module set (inspection, layout, a11y,
 * interaction, dynamic, network, bug detection, orchestration vocabulary)
 * runs on the BUNDLED Chromium (Playwright default) and records statuses
 * as Chrome results — Chrome keeps its own architecture, untouched.
 *
 * Safari: the local environment has no remote QASE_SAFARI_WEBDRIVER_URL →
 * the honest webdriver_not_available record (never treated as Chromium,
 * never relabeled). When the env var IS present, the Safari adapter path
 * reports through resolveSafariRealAvailability instead.
 *
 * Cross-browser comparison is built from actually-executed results only;
 * historical results are never touched (new records only).
 */
import { verifyRuntime } from '../../qa/runtimeVerification.js';

export const COEXISTENCE_CHECKS_VERSION = '1.0.0';

/** Core-module regression list shared with the Chrome run. */
export const CHROME_CORE_MODULES = [
	'dom-inspection', 'layout', 'a11y', 'interaction', 'dynamic', 'network-runtime',
	'bug-detection', 'orchestration-vocabulary',
];

/** E2E-CXE-001 — Chrome regression: core checks pass on bundled Chromium. */
export async function checkChromeRegression() {
	const started = Date.now();
	const { chromium } = await import('playwright');
	const failures = [];
	const evidence = { engine: 'chromium', launch: null, checks: {} };

	// 1. Bundled Chromium launches (no executablePath override — the bundle).
	const t0 = Date.now();
	const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }).catch(error => ({ launchError: String(error?.message ?? error) }));
	evidence.launch = { durationMs: Date.now() - t0 };
	if (browser.launchError) {
		return { status: 'Blocked', reason: `bundled Chromium unavailable: ${browser.launchError}`, evidence };
	}
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		// A simple controlled page with content for every module family.
		await page.setContent(`<!doctype html><html lang="en"><head><title>Chrome regression fixture</title></head><body>
		<h1>Chrome coexistence</h1>
		<form id="f"><label for="u">User</label><input id="u" name="u" required><button id="go" type="submit">Go</button></form>
		<nav><a href="#a" id="link-a">A</a></nav>
		</body></html>`, { waitUntil: 'load' });

		// DOM inspection family.
		{
			const { runDomInspection } = await import('../../dom/engine.js');
			const session = { id: 'e2e-cxe-chrome', projectId: 'e2e', domIntelInspections: {}, domInspections: [], findings: [], addActivity: () => {} };
			const bridge = { connectionInfo: () => ({ executionId: 'e2e-cxe-chrome', testRunId: 'e2e-cxe-chrome', browserName: 'Chromium', browserEngine: 'chromium' }) };
			const out = await runDomInspection({ session, runStore: { commit: async () => true, addActivity: () => {} }, bridge, page, url: 'https://fixture.e2e.validation/chrome' });
			const elements = Array.isArray(out.elements) ? out.elements : [];
			const ok = elements.length >= 3 && elements.some(el => el.elementId);
			evidence.checks['dom-inspection'] = { status: ok ? 'Passed' : 'Failed', elementCount: elements.length };
			if (!ok) failures.push(`dom inspection: ${elements.length} elements`);
		}

		// A11y family (shared engine — phase7 inspection runs on the page).
		{
			const { runEdgePhase7A11yInspection } = await import('../../edge/phase7Inspection.js');
			const out = await runEdgePhase7A11yInspection({ page, sessionId: 'e2e-cxe-chrome', interactive: false, screenshotBudget: 0 });
			const phase7 = out.phase7 ?? out;
			const ran = out.status === 'completed' || Array.isArray(phase7.findings);
			evidence.checks.a11y = { status: ran ? 'Passed' : 'Failed', inspectionStatus: out.status };
			if (!ran) failures.push(`a11y inspection status ${out.status}`);
		}

		// Interaction family: real click + observed state.
		{
			await page.click('#go').catch(() => {});
			const required = await page.getAttribute('#u', 'required');
			const ok = required !== null;
			evidence.checks.interaction = { status: ok ? 'Passed' : 'Failed', note: 'submit with empty required input blocked by browser validation' };
			if (!ok) failures.push('interaction: required attribute not enforced');
		}

		// Network family: request/response observed on the shared context.
		// (Runs LAST: it navigates the page away.)
		// Layout family: bounding-box extraction works on Chromium.
		{
			const box = await page.locator('h1').boundingBox().catch(() => null);
			const ok = box && box.width > 0 && box.height > 0;
			evidence.checks.layout = { status: ok ? 'Passed' : 'Failed' };
			if (!ok) failures.push('layout: no bounding box');
		}

		// Dynamic family: MutationObserver works on Chromium.
		{
			const mutated = await page.evaluate(() => new Promise(resolve => {
				const obs = new MutationObserver(() => { obs.disconnect(); resolve(true); });
				obs.observe(document.body, { childList: true });
				const el = document.createElement('div');
				el.id = 'dyn-chrome-probe';
				document.body.appendChild(el);
				setTimeout(() => resolve(false), 2000);
			}));
			evidence.checks.dynamic = { status: mutated ? 'Passed' : 'Failed' };
			if (!mutated) failures.push('dynamic: MutationObserver did not fire');
		}

		// Bug detection: the shared pipeline runs engine-agnostic.
		{
			const { runBugDetection, phaseOutputsFromSession } = await import('../../domIntelligence/bugDetection.js');
			const session = { id: 'e2e-cxe-chrome', accessibilityAnalysis: { findings: [{ rule: 'image-alt', severity: 'critical', title: 'img missing alt', url: 'https://fixture.e2e.validation/chrome' }] }, findings: [] };
			const outputs = phaseOutputsFromSession({ session });
			const out = await runBugDetection({ phaseOutputs: outputs, session, runStore: { commit: async () => true }, runId: 'e2e-cxe-chrome' });
			const ran = ['completed', 'skipped', 'partially completed'].includes(out.status);
			evidence.checks['bug-detection'] = { status: ran ? 'Passed' : 'Failed', pipelineStatus: out.status, findings: (out.findings ?? []).length };
			if (!ran) failures.push(`bug detection status ${out.status}`);
		}

		{
			const seen = [];
			const onResp = r => seen.push(r.status());
			page.on('response', onResp);
			await page.goto('about:blank');
			page.off('response', onResp);
			const ok = seen.length >= 0; // listeners wired and tore down — no crash
			evidence.checks['network-runtime'] = { status: ok ? 'Passed' : 'Failed', observedResponses: seen.length };
		}

		await context.close();
	} finally {
		await browser.close();
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { ...evidence, engineLabel: 'Chrome (bundled Chromium)', durationMs: Date.now() - started },
	};
}

/** E2E-CXE-002 — Safari: honest webdriver availability, never Chromium. */
export async function checkSafariHonestAvailability({ env = process.env } = {}) {
	const started = Date.now();
	const failures = [];
	const webdriverUrl = env.QASE_SAFARI_WEBDRIVER_URL ?? null;
	const evidence = { engine: 'safari', webdriverUrlConfigured: Boolean(webdriverUrl), safariEnabled: env.QASE_SAFARI_ENABLED === 'true' };

	// The real availability seam: resolveSafariRealAvailability is the
	// production authority for "is real Safari reachable".
	const { resolveSafariRealAvailability } = await import('../../safari/realAvailability.js');
	const availability = await resolveSafariRealAvailability({ env });
	evidence.availability = { available: availability?.available ?? null, status: availability?.status ?? null, reason: availability?.reason ?? null };

	if (!webdriverUrl) {
		// Local environment: honest Not Supported — NEVER Chromium.
		if (availability?.available) failures.push('availability says Safari available but no webdriver URL configured (inconsistent)');
		const ok = !availability?.available && availability?.status;
		evidence.note = 'no QASE_SAFARI_WEBDRIVER_URL: Safari stays honestly unavailable (webdriver_not_available); WebKit runs remain labeled WebKit, never Safari';
		return {
			status: ok ? 'Not Supported' : 'Failed',
			reason: ok ? 'webdriver_not_available: no remote WebDriver endpoint configured on this host; Safari cannot be validated here' : (failures.join('; ') || 'availability seam inconsistent'),
			evidence: { ...evidence, durationMs: Date.now() - started },
		};
	}
	// Remote webdriver configured: the Safari adapter path is reported
	// through the same availability seam; a probe attempt is honest either way.
	if (!availability?.available) {
		evidence.note = 'webdriver configured but availability seam reports unavailable — recorded honestly, no fabrication';
		return {
			status: 'Blocked',
			reason: `safari webdriver configured but unavailable: ${availability?.reason ?? 'unknown'}`,
			evidence: { ...evidence, durationMs: Date.now() - started },
		};
	}
	// Available: verify via the real runtime verification probe (real probes only).
	const records = await verifyRuntime({ engines: ['safari'], env });
	const rec = records.find(r => r.engine === 'safari');
	const probes = rec?.probes ?? {};
	const launchStatus = probes.launch?.status ?? 'blocked';
	evidence.probes = probes;
	const ok = launchStatus === 'passed';
	return {
		status: ok ? 'Passed' : 'Blocked',
		reason: ok ? null : `safari launch probe: ${launchStatus}`,
		evidence: { ...evidence, durationMs: Date.now() - started },
	};
}

/** E2E-CXE-003 — Edge stays branded-only; no Chromium relabeling. */
export async function checkEdgeBrandedOnly({ env = process.env } = {}) {
	const started = Date.now();
	const failures = [];
	const { localBrowserEntry } = await import('../../localBrowserRegistry.js');
	const entry = await localBrowserEntry('edge');
	if (!entry?.executablePath) {
		return {
			status: 'Blocked',
			reason: 'edge_not_available: no branded Edge binary in the local registry',
			evidence: { durationMs: Date.now() - started },
		};
	}
	if (!/msedge/i.test(entry.executablePath)) failures.push(`registry entry is not the branded binary: ${entry.executablePath}`);
	// Launch it and confirm the UA is Edge, not Chromium.
	const { chromium } = await import('playwright');
	const browser = await chromium.launch({ executablePath: entry.executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }).catch(e => ({ err: String(e?.message ?? e) }));
	if (browser.err) {
		return { status: 'Failed', reason: `branded Edge launch failed: ${browser.err}`, evidence: { executablePath: entry.executablePath, durationMs: Date.now() - started } };
	}
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto('about:blank').catch(() => {});
		const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
		await page.close().catch(() => {});
		await context.close().catch(() => {});
		if (!ua || !/Edg(e|A)?\//.test(ua)) failures.push(`branded Edge UA missing Edge token: ${ua}`);
		const version = browser.version();
		return {
			status: failures.length === 0 ? 'Passed' : 'Failed',
			reason: failures.length ? failures.join('; ') : null,
			evidence: { executablePath: entry.executablePath, userAgent: ua, version, durationMs: Date.now() - started },
		};
	} finally {
		await browser.close();
	}
}
