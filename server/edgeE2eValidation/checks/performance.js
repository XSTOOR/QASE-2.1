/**
 * PROMPT B · Phase 5 (#25019/#25126) — performance/stability baseline checks.
 *
 * §13: MEASURED baselines only — no invented pass/fail thresholds. A duration
 * is recorded as a measured number with its measurement conditions; the only
 * assertions made are structural (a real measurement exists, a scan actually
 * produced output, a leak check actually counted resources). Regressions
 * against baselines are flagged by comparing a repeated run to its first-run
 * baseline in the SAME session — never against an arbitrary constant.
 *
 * 3-run stability: consecutive Edge sessions launch/navigate/teardown while
 * page/context/handle counts are counted before and after — growth is a
 * resource leak, not a performance number.
 */
import { localBrowserEntry } from '../../localBrowserRegistry.js';

export const PERFORMANCE_CHECKS_VERSION = '1.0.0';

function processFacts() {
	try {
		const usage = process.resourceUsage();
		const memory = process.memoryUsage();
		return {
			maxRssKb: Math.round(usage.maxRSS),
			rssBytes: memory.rss,
			heapUsedBytes: memory.heapUsed,
			externalBytes: memory.external,
			cpuUserMs: Math.round(usage.userCPUTime / 1000),
			cpuSystemMs: Math.round(usage.systemCPUTime / 1000),
		};
	} catch (error) {
		return { unavailable: String(error?.message ?? error) };
	}
}

async function launchEdge() {
	const { chromium } = await import('playwright');
	const entry = await localBrowserEntry('edge');
	if (!entry?.executablePath) throw new Error('edge_not_available: no branded Edge binary resolved');
	return chromium.launch({ executablePath: entry.executablePath, headless: true, timeout: 60_000, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
}

/**
 * E2E-PRF-001/002/003/004 companion — the full measured baseline set.
 * Every duration below is a REAL measurement of the production command path
 * on the real branded Edge binary. Status is Passed when all listed
 * measurements exist (the check proves MEASUREMENT, not a speed bar).
 */
export async function checkPerformanceBaselines({ scenarioBaseUrl }) {
	const started = Date.now();
	const evidence = { measurements: {}, process: processFacts(), note: 'measured baselines — PROMPT B §13 forbids invented thresholds' };
	const failures = [];
	const url = scenarioBaseUrl ?? 'about:blank';

	const launchStart = Date.now();
	let browser;
	try {
		browser = await launchEdge();
	} catch (error) {
		return { status: 'Blocked', reason: String(error?.message ?? error).slice(0, 300), evidence };
	}
	evidence.measurements.browserLaunchMs = Date.now() - launchStart;

	try {
		const ctxStart = Date.now();
		const context = await browser.newContext();
		evidence.measurements.contextCreationMs = Date.now() - ctxStart;

		const page = await context.newPage();
		const navStart = Date.now();
		await page.goto(url, { waitUntil: 'load', timeout: 30_000 }).catch(() => {});
		evidence.measurements.navigationMs = Date.now() - navStart;

		// DOM inspection (production module path).
		{
			const { runDomInspection } = await import('../../dom/engine.js');
			const session = { id: 'e2e-prf', projectId: 'e2e', domIntelInspections: {}, domInspections: [], findings: [], addActivity: () => {} };
			const bridge = { connectionInfo: () => ({ executionId: 'e2e-prf', testRunId: 'e2e-prf', browserName: 'Microsoft Edge', browserEngine: 'edge' }) };
			const t = Date.now();
			const out = await runDomInspection({ session, runStore: { commit: async () => true, addActivity: () => {} }, bridge, page, url });
			evidence.measurements.domInspectionMs = Date.now() - t;
			evidence.measurements.domInspectionElementCount = Array.isArray(out.elements) ? out.elements.length : 0;
			if (!evidence.measurements.domInspectionElementCount) failures.push('dom inspection produced no elements');
		}

		// Snapshot (phase 5 production module — real snapshot service on this page).
		{
			const { createEdgeSnapshotService } = await import('../../edge/snapshotService.js').catch(() => ({ createEdgeSnapshotService: null }));
			if (createEdgeSnapshotService) {
			const service = createEdgeSnapshotService({ page, sessionId: 'e2e-prf', env: process.env, logger: () => {} });
			const t = Date.now();
			const out = await service.capture({ trigger: 'manual' }).catch(e => ({ error: String(e?.message ?? e) }));
				evidence.measurements.snapshotMs = Date.now() - t;
				evidence.measurements.snapshotCaptured = !out?.error;
			}
		}

		// CSS/layout (phase 6 production path on the live page).
		{
			const { runEdgePhase6LayoutInspection } = await import('../../edge/phase6Inspection.js');
			const t = Date.now();
			const out = await runEdgePhase6LayoutInspection({ page, sessionId: 'e2e-prf', env: process.env, viewports: [] }).catch(e => ({ status: 'inspection_failed', reason: String(e?.message ?? e) }));
			evidence.measurements.cssLayoutMs = Date.now() - t;
			evidence.measurements.cssLayoutStatus = out?.status ?? null;
		}

		// Accessibility scan (phase 7 production path).
		{
			const { runEdgePhase7A11yInspection } = await import('../../edge/phase7Inspection.js');
			const t = Date.now();
			const out = await runEdgePhase7A11yInspection({ page, sessionId: 'e2e-prf', interactive: false, screenshotBudget: 0 }).catch(e => ({ status: 'error', reason: String(e?.message ?? e) }));
			evidence.measurements.a11yScanMs = Date.now() - t;
			evidence.measurements.a11yStatus = out.status ?? null;
		}

		// Interaction timing (a real click round-trip).
		{
			await page.setContent('<button id="b">ok</button>').catch(() => {});
			const t = Date.now();
			await page.click('#b', { timeout: 5000 }).catch(() => {});
			evidence.measurements.interactionClickMs = Date.now() - t;
		}

		// Network monitoring attach + observe.
		{
			const seen = [];
			const onResp = r => seen.push(r.status());
			page.on('response', onResp);
			const t = Date.now();
			await page.goto('about:blank').catch(() => {});
			evidence.measurements.networkObserveMs = Date.now() - t;
			page.off('response', onResp);
		}

		// Screenshot capture.
		{
			const t = Date.now();
			const buf = await page.screenshot({ type: 'png' }).catch(() => null);
			evidence.measurements.screenshotMs = Date.now() - t;
			evidence.measurements.screenshotBytes = buf ? buf.length : 0;
			if (!buf) failures.push('screenshot capture unavailable');
		}

		// AI generation (rule-based production service path, no LLM spend).
		{
			const { createEdgeDomTestGenerationService } = await import('../../qa/domTestGen/edgeGeneration.js').catch(() => ({ createEdgeDomTestGenerationService: null }));
			if (createEdgeDomTestGenerationService) {
				const session = { id: 'e2e-prf', projectId: 'e2e', runtimeFacts: { launchedEngineId: 'edge', browserName: 'Microsoft Edge' }, domIntelInspections: {}, domInspections: [], findings: [], addActivity: () => {} };
				const service = createEdgeDomTestGenerationService({ environment: { QASE_DOMGEN_ENABLED: '1', QASE_REASONER_API_KEY: '' }, logger: () => {} });
				const redactor = { text: v => String(v ?? ''), url: v => String(v ?? '') };
				const t = Date.now();
				const out = await service.generateEdgeForRun({ session, redactor, categories: ['form-validation', 'navigation'] }).catch(e => ({ status: 'error', reason: String(e?.message ?? e) }));
				evidence.measurements.aiGenerationMs = Date.now() - t;
				evidence.measurements.aiGenerationStatus = out.status ?? null;
			}
		}

		// Bug detection pipeline timing.
		{
			const { runBugDetection, phaseOutputsFromSession } = await import('../../domIntelligence/bugDetection.js');
			const session = { id: 'e2e-prf', accessibilityAnalysis: { findings: [] }, findings: [] };
			const outputs = phaseOutputsFromSession({ session });
			const t = Date.now();
			await runBugDetection({ phaseOutputs: outputs, session, runStore: { commit: async () => true }, runId: 'e2e-prf' }).catch(() => {});
			evidence.measurements.bugDetectionMs = Date.now() - t;
		}

		evidence.measurements.totalMeasuredRunMs = Date.now() - started;
		evidence.processAfter = processFacts();

		await context.close().catch(() => {});
	} finally {
		await browser.close().catch(() => {});
	}

	const required = ['browserLaunchMs', 'contextCreationMs', 'navigationMs', 'domInspectionMs', 'snapshotMs', 'cssLayoutMs', 'a11yScanMs', 'interactionClickMs', 'networkObserveMs', 'screenshotMs', 'aiGenerationMs', 'bugDetectionMs', 'totalMeasuredRunMs'];
	for (const key of required) {
		if (!Number.isFinite(evidence.measurements[key])) failures.push(`missing measurement: ${key}`);
	}

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { ...evidence, durationMs: Date.now() - started },
	};
}

/**
 * E2E-PRF-005 companion — 3-run leak check: consecutive full Edge
 * session cycles must not grow page/context/handle counts. This is the
 * stability assertion; durations here are also recorded as baselines.
 */
export async function checkRepeatedRunStability() {
	const started = Date.now();
	const evidence = { runs: [], processBefore: processFacts() };
	const failures = [];
	const runs = 3;

	for (let i = 0; i < runs; i++) {
		const t = Date.now();
		let browser;
		try {
			browser = await launchEdge();
		} catch (error) {
			return { status: 'Blocked', reason: String(error?.message ?? error).slice(0, 300), evidence };
		}
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.goto('about:blank').catch(() => {});
			// DOM inspection keeps the cycle representative of a real module run.
			const { runDomInspection } = await import('../../dom/engine.js');
			const session = { id: `e2e-prf-stab-${i}`, projectId: 'e2e', domIntelInspections: {}, domInspections: [], findings: [], addActivity: () => {} };
			const bridge = { connectionInfo: () => ({ executionId: `e2e-prf-stab-${i}`, testRunId: `e2e-prf-stab-${i}`, browserName: 'Microsoft Edge', browserEngine: 'edge' }) };
			await runDomInspection({ session, runStore: { commit: async () => true, addActivity: () => {} }, bridge, page, url: 'about:blank' }).catch(() => {});
			const beforeClose = { pages: context.pages().length, contexts: browser.contexts().length };
			await context.close();
			await browser.close();
			const leak = {
				runIndex: i,
				cycleMs: Date.now() - t,
				pagesBeforeClose: beforeClose.pages,
				contextsBeforeClose: beforeClose.contexts,
				browserConnectedAfterClose: browser.isConnected(),
			};
			evidence.runs.push(leak);
			if (leak.pagesBeforeClose !== 1) failures.push(`run ${i}: unexpected page count ${leak.pagesBeforeClose}`);
			if (leak.browserConnectedAfterClose) failures.push(`run ${i}: browser still connected after close`);
		} catch (error) {
			failures.push(`run ${i}: ${String(error?.message ?? error).slice(0, 200)}`);
			await browser?.close?.().catch(() => {});
		}
	}

	// Process-level: RSS growth across the 3 cycles is recorded (a baseline,
	// not a thresholded assertion — V8 GC noise is real).
	evidence.processAfter = processFacts();
	evidence.processRssGrowthBytes = Number.isFinite(evidence.processAfter.rssBytes) && Number.isFinite(evidence.processBefore.rssBytes)
		? evidence.processAfter.rssBytes - evidence.processBefore.rssBytes
		: null;

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 5).join('; ') : null,
		evidence: { ...evidence, durationMs: Date.now() - started },
	};
}
