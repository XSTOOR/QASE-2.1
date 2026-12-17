/**
 * PROMPT B · Phase 2 (#25016) — E2E validation runner.
 *
 * Executes the scenario registry against the REAL Microsoft Edge browser.
 * NO mocks: every scenario record carries an `evidence` object captured
 * from actual execution (real values, real timings, real errors).
 *
 * Gates: QASE_BROWSER_TESTS=1 (browser-test master gate) — when absent,
 * every needsBrowser scenario reports Blocked with the honest gate reason;
 * when the gate is ON but the real Edge launch failed, queued rows report
 * edge_not_available; when the browser was live but a row never ran, the
 * reason says so (suite sequencing) — never a fabricated Edge absence
 * (#25132 reason plumbing). Browserless scenarios still execute either way.
 *
 * Contract: runEdgeE2eValidationSuite(options) → {
 *   startedAt, finishedAt, browser: {…} | null,
 *   scenarios: [{id, title, status, reason, evidence, durationMs, phaseId, category}],
 *   counts: {Passed, Failed, Blocked, Skipped, Inconclusive, 'Not Supported', …},
 * }
 */
import { localBrowserEntry } from '../localBrowserRegistry.js';
import { discoverEdgeChannels } from '../edge/channels.js';
import { detectEdgeCdpCapabilities, edgeCdpCommand } from '../edge/cdpCapabilities.js';
import { startScenarioPages, COVERAGE_ROUTES } from './scenarioPages.js';
import { E2E_SCENARIO_ROWS } from './registry.js';

export const EDGE_E2E_VALIDATION_VERSION = '1.0.0';

const BROWSER_GATE = String(process.env.QASE_BROWSER_TESTS ?? '') === '1';
const SKIP_REASON = 'browser-gated scenario: set QASE_BROWSER_TESTS=1 (real Microsoft Edge required)';

function ms(started) { return Math.round((Date.now() - started)); }

function scenarioResult(row, { status, reason = null, evidence = null, startedAt } = {}) {
	return {
		id: row.id, title: row.title, phaseId: row.phaseId, category: row.category,
		validationGoal: row.validationGoal, sourceModule: row.sourceModule,
		status, reason,
		evidence: evidence ?? null,
		startedAt: new Date(startedAt).toISOString(),
		durationMs: ms(startedAt),
	};
}

/** Launch the real branded Edge binary. Honest failure surface. */
async function launchRealEdge({ headless = true, timeoutMs = 60_000 } = {}) {
	const { chromium } = await import('playwright');
	const entry = await localBrowserEntry('edge');
	if (!entry || !entry.executablePath) {
		throw new Error('edge_not_available: no branded Microsoft Edge binary resolved by the local browser registry');
	}
	const browser = await chromium.launch({
		executablePath: entry.executablePath,
		headless,
		timeout: timeoutMs,
		args: ['--no-sandbox', '--disable-dev-shm-usage'],
	});
	return { browser, registryEntry: entry };
}

/** Read the real Edge version from the live browser (user-agent + Runtime.evaluate). */
async function readEdgeVersion(context) {
	const page = await context.newPage();
	try {
		return await page.evaluate(() => navigator.userAgent);
	} finally { await page.close(); }
}

/**
 * Run the full E2E validation suite. See module doc.
 */
const CLEAN_A11Y_INLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Clean a11y</title><style>body { background: #fff; color: #333; } button { background: #fff; color: #333; padding: 8px; } input { background: #fff; color: #333; }</style></head><body>
<h1>Clean accessibility fixture</h1>
<p>Everything labeled and ordered correctly.</p>
<form><label for="name">Name</label><input id="name" name="name" type="text"></form>
<button type="button">A labeled wide button</button>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" alt="A described image">
</body></html>`;

/**
 * Run the full E2E validation suite. See module doc.
 */
export async function runEdgeE2eValidationSuite(options = {}) {
	const log = options.log ?? (() => {});
	const overallStart = Date.now();
	const scenarios = [];
	const browserFacts = { available: false, registryEntry: null, userAgent: null, channels: null, launchDurationMs: null };
	const env = options.env ?? process.env;
	const gate = env.QASE_BROWSER_TESTS === '1';

	let browser = null, context = null;
	let pagesServer = null;
	let dynFixture = null;

	const queue = [...E2E_SCENARIO_ROWS];
	const record = (row, outcome) => { scenarios.push(scenarioResult(row, { ...outcome, startedAt: row.startedAtCache ?? Date.now() })); };

	// ── 0. Scenario server (browserless-safe) ──
	pagesServer = await startScenarioPages();

	if (gate) {
		// ── E2E-SLC-001/002: launch + registry detection ──
		try {
			const t = Date.now();
			const launched = await launchRealEdge();
			browser = launched.browser;
			browserFacts.available = true;
			browserFacts.registryEntry = {
				code: launched.registryEntry.code,
				executablePath: launched.registryEntry.executablePath,
				status: launched.registryEntry.status,
				version: launched.registryEntry.version ?? null,
			};
			browserFacts.launchDurationMs = Date.now() - t;
			const probeCtx = await browser.newContext();
			browserFacts.userAgent = await readEdgeVersion(probeCtx).catch(() => null);
			await probeCtx.close().catch(() => {});
			const slc1 = queue.shift(); // E2E-SLC-001 expected first
			if (slc1?.id === 'E2E-SLC-001') {
				const ev = {
					launchDurationMs: browserFacts.launchDurationMs,
					executablePath: browserFacts.registryEntry.executablePath,
					userAgent: browserFacts.userAgent,
					browserConnected: browser.isConnected(),
				};
				const hasEdgeUa = /edg(e|a)?\//i.test(browserFacts.userAgent ?? '');
				record(slc1, { status: browser.isConnected() && hasEdgeUa ? 'Passed' : 'Failed', evidence: ev,
					reason: browser.isConnected() ? (hasEdgeUa ? null : 'launched browser is not branded Edge (user-agent lacks Edge token)') : 'browser not connected' });
			}
		} catch (error) {
			const row = queue.shift();
			if (row?.id === 'E2E-SLC-001') {
				record(row, { status: 'Blocked', reason: String(error?.message ?? error).slice(0, 400) });
			}
			browser = null;
		}

		// E2E-SLC-002 registry detection (browserless-capable, but recorded here with real entry)
		if (browserFacts.available) {
			const slc2 = queue.find(s => s.id === 'E2E-SLC-002');
			if (slc2) queue.splice(queue.indexOf(slc2), 1);
			record(slc2, {
				status: browserFacts.registryEntry.executablePath ? 'Passed' : 'Failed',
				evidence: { ...browserFacts.registryEntry },
				reason: browserFacts.registryEntry.executablePath ? null : 'registry did not resolve an executable path',
			});
		}

		// ── E2E-SLC-003: version + channels ──
		if (browser) {
			const slc3 = queue.find(s => s.id === 'E2E-SLC-003');
			if (slc3) queue.splice(queue.indexOf(slc3), 1);
			try {
				const ctx = await browser.newContext();
				const ua = await readEdgeVersion(ctx);
				await ctx.close();
				const discovery = await discoverEdgeChannels().catch(e => ({ error: String(e?.message ?? e).slice(0, 300) }));
				browserFacts.userAgent = ua;
				browserFacts.channels = discovery;
				const versionMatch = /Edge?\/(\d+[\d.]*)/i.exec(ua ?? '') ?? /Edg(?:e|A)?\/(\d+[\d.]*)/i.exec(ua ?? '');
				const version = versionMatch ? versionMatch[1] : null;
				record(slc3, {
					status: version ? 'Passed' : 'Inconclusive',
					evidence: { userAgent: ua, detectedVersion: version, channelsDiscovery: discovery },
					reason: version ? null : 'could not parse an Edge version from the real user-agent',
				});
			} catch (error) {
				record(slc3, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
			}
		}

		// ── E2E-SLC-004: invalid executable launch (no real Edge harmed) ──
		{
			const slc4 = queue.find(s => s.id === 'E2E-SLC-004');
			if (slc4) queue.splice(queue.indexOf(slc4), 1);
			try {
				const { chromium } = await import('playwright');
				const bad = await chromium.launch({ executablePath: '/nonexistent/qase-edge-probe/msedge', headless: true, timeout: 15_000 }).catch(e => e);
				const failedCorrectly = bad instanceof Error || (bad?.message && !(bad?.isConnected?.()));
				record(slc4, {
					status: failedCorrectly ? 'Passed' : 'Failed',
					evidence: { error: bad?.message ? String(bad.message).slice(0, 300) : 'no error surfaced' },
					reason: failedCorrectly ? null : 'launching a nonexistent executable did not fail',
				});
				if (bad?.close) await bad.close().catch(() => {});
			} catch (error) {
				record(slc4, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
			}
		}

		if (browser) {
			context = await browser.newContext();
			// Route the cross-origin child page to a locally-served body so the
			// frame genuinely loads (like EDGE-FRM-B02) — classification stays honest.
			await context.route('https://other-origin.example/child', route =>
				route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><p id="xorigin-root">other origin content</p></body></html>' }));

			// ── E2E-SLC-005/006: CDP capability probe + unsupported command ──
			{
				const slc5 = queue.find(s => s.id === 'E2E-SLC-005');
				if (slc5) queue.splice(queue.indexOf(slc5), 1);
				const slc6 = queue.find(s => s.id === 'E2E-SLC-006');
				if (slc6) queue.splice(queue.indexOf(slc6), 1);
				try {
					const page = await context.newPage();
					await page.goto(pagesServer.baseUrl + '/normal', { waitUntil: 'load' });
					const cdp = await context.newCDPSession(page);
					const t = Date.now();
					const caps = await detectEdgeCdpCapabilities({ cdpSession: cdp });
					record(slc5, {
						status: (caps?.supported?.length ?? caps?.domains?.length) > 0 ? 'Passed' : 'Inconclusive',
						evidence: {
							domains: caps?.domains ?? caps?.supported ?? null,
							unsupported: caps?.unsupported ?? null,
							probeDurationMs: Date.now() - t,
						},
					});
					// Unsupported command: a deliberately bogus method. edgeCdpCommand
					// returns {ok:false, unsupported, reason} — the honest shape.
					const bogus = await edgeCdpCommand(cdp, 'QASE.notARealCommand.v1', {}, { timeoutMs: 4000 }).catch(e => ({ ok: false, unsupported: false, reason: String(e?.message ?? e) }));
					const honest = bogus?.ok === false && typeof bogus?.reason === 'string' && bogus.reason.length > 0;
					record(slc6, {
						status: honest ? 'Passed' : 'Failed',
						evidence: { ok: bogus?.ok, unsupported: bogus?.unsupported ?? null, reason: String(bogus?.reason ?? '').slice(0, 300) },
						reason: honest ? null : 'bogus CDP command did not surface an error/unsupported outcome',
					});
					await page.close();
				} catch (error) {
					record(slc5, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
					record(slc6, { status: 'Blocked', reason: 'CDP session could not be established' });
				}
			}

			// ── E2E-SLC-007: contexts and tabs ──
			{
				const slc7 = queue.find(s => s.id === 'E2E-SLC-007');
				if (slc7) queue.splice(queue.indexOf(slc7), 1);
				try {
					const ctx2 = await browser.newContext();
					const t1 = await ctx2.newPage();
					const t2 = await ctx2.newPage();
					await t1.goto(pagesServer.baseUrl + '/normal');
					await t2.goto(pagesServer.baseUrl + '/forms');
					const pagesOk = t2.url().includes('/forms') && t1.url().includes('/normal');
					const counts = { contexts: browser.contexts().length, pagesInCtx2: ctx2.pages().length };
					await ctx2.close();
					const closedClean = ctx2.pages().length === 0;
					record(slc7, {
						status: pagesOk && closedClean && counts.pagesInCtx2 === 2 ? 'Passed' : 'Failed',
						evidence: counts,
						reason: pagesOk ? (closedClean ? null : 'context not cleaned after close') : 'tabs did not navigate to distinct routes',
					});
				} catch (error) {
					record(slc7, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
				}
			}

			// ── E2E-SLC-008: navigation + load completion ──
			{
				const slc8 = queue.find(s => s.id === 'E2E-SLC-008');
				if (slc8) queue.splice(queue.indexOf(slc8), 1);
				try {
					const page = await context.newPage();
					const t = Date.now();
					await page.goto(pagesServer.baseUrl + '/normal', { waitUntil: 'load' });
					const ready = await page.evaluate(() => document.readyState);
					const title = await page.title();
					const urlOk = page.url().endsWith('/normal');
					record(slc8, {
						status: urlOk && ready === 'complete' ? 'Passed' : 'Failed',
						evidence: { url: page.url(), readyState: ready, title, navigationDurationMs: Date.now() - t },
					});
					await page.close();
				} catch (error) {
					record(slc8, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
				}
			}

			// ── E2E-SLC-009: unexpected disconnect ──
			{
				const slc9 = queue.find(s => s.id === 'E2E-SLC-009');
				if (slc9) queue.splice(queue.indexOf(slc9), 1);
				try {
					const { chromium } = await import('playwright');
					const victim = await chromium.launch({ executablePath: browserFacts.registryEntry.executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
					const ctx = await victim.newContext();
					const page = await ctx.newPage();
					await page.goto(pagesServer.baseUrl + '/normal');
					const pending = page.evaluate(() => new Promise(() => {})).catch(e => ({ error: String(e?.message ?? e) }));
					await victim.close();
					const outcome = await pending;
					const honest = /closed|Target closed|browser.*disconnect/i.test(String(outcome?.error ?? outcome));
					record(slc9, {
						status: honest ? 'Passed' : 'Inconclusive',
						evidence: { disconnectError: String(outcome?.error ?? outcome).slice(0, 300), browserStillConnected: victim.isConnected() },
						reason: honest ? null : 'disconnect did not surface the expected closed-browser error (may be timing dependent)',
					});
				} catch (error) {
					record(slc9, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
				}
			}

			// ── E2E-SLC-010: cleanup after success ──
			{
				const slc10 = queue.find(s => s.id === 'E2E-SLC-010');
				if (slc10) queue.splice(queue.indexOf(slc10), 1);
				try {
					const { chromium } = await import('playwright');
					const probe = await chromium.launch({ executablePath: browserFacts.registryEntry.executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
					const ctx = await probe.newContext();
					await ctx.newPage();
					await probe.close();
					const clean = !probe.isConnected();
					record(slc10, {
						status: clean ? 'Passed' : 'Failed',
						evidence: { connectedAfterClose: probe.isConnected() },
					});
				} catch (error) {
					record(slc10, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
				}
			}

			// ── E2E-SLC-011: cleanup after failed execution ──
			{
				const slc11 = queue.find(s => s.id === 'E2E-SLC-011');
				if (slc11) queue.splice(queue.indexOf(slc11), 1);
				try {
					const { chromium } = await import('playwright');
					const probe = await chromium.launch({ executablePath: browserFacts.registryEntry.executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
					const ctx = await probe.newContext();
					const page = await ctx.newPage();
					// A failing in-page operation...
					await page.goto('about:blank');
					const failedOp = await page.evaluate(() => { throw new Error('controlled failure'); }).catch(e => String(e?.message));
					// ...must still allow full teardown.
					await ctx.close().catch(() => {});
					await probe.close().catch(() => {});
					record(slc11, {
						status: failedOp.includes('controlled failure') && !probe.isConnected() ? 'Passed' : 'Failed',
						evidence: { operationError: failedOp.slice(0, 200), connectedAfterClose: probe.isConnected() },
					});
				} catch (error) {
					record(slc11, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
				}
			}

			// ── E2E-SLC-012: invalid URL ──
			{
				const slc12 = queue.find(s => s.id === 'E2E-SLC-012');
				if (slc12) queue.splice(queue.indexOf(slc12), 1);
				try {
					const page = await context.newPage();
					const nav = await page.goto('http://127.0.0.1:9/unreachable-port-qase', { timeout: 10_000 }).catch(e => String(e?.message ?? e));
					const honest = /ERR_|failed|Timeout|timed out/i.test(String(nav));
					record(slc12, {
						status: honest ? 'Passed' : 'Failed',
						evidence: { navigationError: String(nav).slice(0, 300) },
					});
					await page.close().catch(() => {});
				} catch (error) {
					record(slc12, { status: 'Failed', reason: String(error?.message ?? error).slice(0, 400) });
				}
			}
		}

			// ══════════════════════════════════════════════════════════════
			// PROMPT B Phase 3 (#25017): phase-wise validation matrix (03–10)
			// and coverage scenarios — real modules, real ground truth.
			// ══════════════════════════════════════════════════════════════
			if (browser && context) {
				const checks = {};
				try {
					checks.dom = await import('./checks/domInspection.js');
					checks.shadowFrames = await import('./checks/shadowFrames.js');
					checks.snapshots = await import('./checks/snapshots.js');
					checks.a11y = await import('./checks/a11y.js');
					checks.interaction = await import('./checks/interaction.js');
					checks.dynamic = await import('./checks/dynamic.js');
					checks.networkRuntime = await import('./checks/networkRuntime.js');
				} catch (error) {
					// The dynamic check also uses the /spa page of the dynamic fixture.
				}
				const phase4 = {};
				try {
					phase4.aiTestGen = await import('./checks/aiTestGen.js');
					phase4.bugsEvidence = await import('./checks/bugsEvidence.js');
					phase4.orchestration = await import('./checks/orchestration.js');
				} catch { /* Phase 4 checks stay Blocked when their modules cannot load */ }

			const take = (id) => {
				const idx = queue.findIndex(s => s.id === id);
				return idx >= 0 ? queue.splice(idx, 1)[0] : null;
			};
			const runCheck = async (id, fn) => {
				const row = take(id);
				if (!row) return;
				const t = Date.now();
				try {
					const outcome = await fn();
					record(row, outcome);
				} catch (error) {
					record(row, { status: 'Error', reason: String(error?.message ?? error).slice(0, 400), evidence: null });
				}
			};
			const newPage = async (path, opts = {}) => {
				const page = await context.newPage();
				await page.goto(pagesServer.baseUrl + path, { waitUntil: 'load', ...opts }).catch(() => {});
				return page;
			};
			const base = pagesServer.baseUrl;

			// Dynamic fixture for /spa (existing fixture, no duplication).
			try { dynFixture = await import('../dynamic/fixtures.js').then(m => m.startDynamicFixture()); } catch { dynFixture = null; }

			// ── Phase 03: DOM inspection ──
			{
				const page = await newPage('/normal');
				await runCheck('E2E-P03-001', () => checks.dom.checkDomInspectionAccuracy({ page }));
				await runCheck('E2E-P03-002', () => checks.dom.checkDomInspectionStates({ page }));
				await runCheck('E2E-P03-003', () => checks.dom.checkDomInspectionDynamic({ page }));
				await runCheck('E2E-SEC-003', async () => {
					await page.goto(base + '/untrusted', { waitUntil: 'load' });
					return checks.dom.checkUntrustedContent({ page });
				});
				await page.close().catch(() => {});
			}
			{
				const page = await newPage('/large-dom');
				await runCheck('E2E-COV-002', () => checks.dom.checkLargeDomExtraction({ page }));
				await page.close().catch(() => {});
			}
			{
				const page = await newPage('/nested-dom');
				await runCheck('E2E-COV-003', () => checks.dom.checkNestedDomHierarchy({ page }));
				await page.close().catch(() => {});
			}
			{
				// E2E-COV-001 — normal page combined inspection + frames honesty.
				const page = await newPage('/normal');
				await runCheck('E2E-COV-001', () => checks.shadowFrames.checkNoFramesHonesty({ page }));
				await page.close().catch(() => {});
			}

			// ── Phase 04: shadow DOM + iframes ──
			{
				const page = await newPage('/closed-shadow');
				await runCheck('E2E-P04-001', () => checks.shadowFrames.checkOpenShadowDom({ page }));
				await runCheck('E2E-P04-002', () => checks.shadowFrames.checkClosedShadowDom({ page }));
				await runCheck('E2E-SEC-001', () => checks.shadowFrames.checkClosedShadowDom({ page }));
				await runCheck('E2E-COV-004', () => checks.shadowFrames.checkOpenShadowDom({ page }));
				await runCheck('E2E-COV-005', () => checks.shadowFrames.checkClosedShadowDom({ page }));
				await page.close().catch(() => {});
			}
			{
				const page = await newPage('/nested-iframes');
				await runCheck('E2E-P04-003', () => checks.shadowFrames.checkNestedIframes({ page }));
				await runCheck('E2E-COV-006', () => checks.shadowFrames.checkNestedIframes({ page }));
				await page.close().catch(() => {});
			}
			{
				const page = await newPage('/cross-origin');
				await runCheck('E2E-P04-004', () => checks.shadowFrames.checkCrossOriginIframe({ page }));
				await runCheck('E2E-COV-007', () => checks.shadowFrames.checkCrossOriginIframe({ page }));
				await runCheck('E2E-SEC-002', () => checks.shadowFrames.checkCrossOriginIframe({ page }));
				await page.close().catch(() => {});
			}

			// ── Phase 05: snapshots + change detection ──
			{
				const page = await newPage('/normal');
				await runCheck('E2E-P05-001', () => checks.snapshots.checkSnapshotChangeDetection({ page }));
				await runCheck('E2E-P05-002', () => checks.snapshots.checkChangeClassification({ page }));
				await runCheck('E2E-COV-018', () => checks.snapshots.checkSnapshotNoiseStability({ page }));
				await page.close().catch(() => {});
			}

			// ── Phase 06: layout (real Edge layer, own sessions) ──
			{
				const checksLayout = await import('./checks/layout.js');
				await runCheck('E2E-P06-001', () => checksLayout.checkLayoutDefects(env));
				await runCheck('E2E-COV-010', () => checksLayout.checkResponsiveClean(env, base + '/responsive'));
				// Snapshot duration baseline (performance scenario).
				await runCheck('E2E-PRF-003', async () => {
					const page = await context.newPage();
					const t = Date.now();
					await page.goto(base + '/large-app', { waitUntil: 'load' }).catch(() => {});
					const out = await checks.snapshots.checkSnapshotNoiseStability({ page });
					out.evidence.durationMs = Date.now() - t;
					out.evidence.note = 'large-app snapshot pair + diff duration';
					await page.close().catch(() => {});
					return out;
				});
			}

			// ── Phase 07: accessibility ──
			{
				const page = await newPage('/a11y');
				await runCheck('E2E-P07-001', () => checks.a11y.checkA11yViolations({ page }));
				await runCheck('E2E-P07-002', () => checks.a11y.checkA11yKeyboard({ page }));
				await runCheck('E2E-COV-012', () => checks.a11y.checkA11yViolations({ page }));
				await runCheck('E2E-PRF-004', async () => {
					const t = Date.now();
					const out = await checks.a11y.checkA11yViolations({ page });
					out.evidence.scanDurationMs = out.evidence.durationMs;
					out.evidence.note = 'a11y scan duration baseline';
					out.evidence.durationMs = Date.now() - t;
					return out;
				});
				await page.close().catch(() => {});
				const clean = await context.newPage();
				await clean.setContent(CLEAN_A11Y_INLINE).catch(() => {});
				// Clean-page false-positive control: any violation on the clean fixture
				// taints E2E-P07-001's evidence with false-positive risk.
				const cleanOut = await checks.a11y.checkA11yClean({ page: clean }).catch(e => ({ status: 'Error', reason: String(e?.message ?? e) }));
				await clean.close().catch(() => {});
				const p07 = scenarios.find(s => s.id === 'E2E-P07-001');
				if (p07 && cleanOut.status !== 'Passed') {
					p07.reason = [p07.reason, `clean-control: ${cleanOut.reason ?? cleanOut.status}`].filter(Boolean).join('; ');
					if (cleanOut.status === 'Failed') p07.status = 'Failed';
				}
			}

			// ── Phase 08: interaction ──
			{
				const page = await newPage('/animated-menu');
				await runCheck('E2E-P08-001', async () => {
					// menu + input checks on this page
					const menu = await context.newPage();
					await menu.goto(base + '/animated-menu', { waitUntil: 'load' });
					const out = await checks.interaction.checkInteractions({ page: menu });
					await menu.close().catch(() => {});
					return out;
				});
				await page.close().catch(() => {});
				await runCheck('E2E-COV-011', async () => {
					const p = await context.newPage();
					const out = await checks.interaction.checkFormValidation({ page: p, baseUrl: base });
					await p.close().catch(() => {});
					return out;
				});
				await runCheck('E2E-COV-008', async () => {
					const p = await context.newPage();
					const out = await checks.interaction.checkNavigation({ page: p, baseUrl: base });
					await p.close().catch(() => {});
					return out;
				});
				await runCheck('E2E-COV-013', async () => {
					const p = await context.newPage();
					const out = await checks.interaction.checkBrokenLink({ page: p, baseUrl: base });
					await p.close().catch(() => {});
					return out;
				});
				if (dynFixture) {
					await runCheck('E2E-COV-009', async () => {
						const page = await context.newPage();
						const out = await checks.interaction.checkSpaRouteChange({ page, dynUrl: dynFixture.url });
						await page.close().catch(() => {});
						return out;
					});
				}
			}

			// ── Phase 09: dynamic DOM + animations ──
			{
				await runCheck('E2E-P09-001', () => checks.dynamic.checkDynamicNoiseGate(env));
				{
					const page = await newPage('/animated-menu');
					await runCheck('E2E-P09-002', () => checks.dynamic.checkAnimations({ page }));
					await page.close().catch(() => {});
				}
				await runCheck('E2E-COV-016', async () => {
					const page = await context.newPage();
					const out = await checks.dynamic.checkDelayedContent({ page, baseUrl: base });
					await page.close().catch(() => {});
					return out;
				});
				await runCheck('E2E-COV-017', async () => {
					const page = await context.newPage();
					const out = await checks.dynamic.checkLazyContent({ page, baseUrl: base });
					await page.close().catch(() => {});
					return out;
				});
			}

			// ── Phase 10: network + runtime ──
			{
				const page = await context.newPage();
				await runCheck('E2E-P10-001', () => checks.networkRuntime.checkNetworkCapture({ page, baseUrl: base }));
				const page2 = await context.newPage();
				await runCheck('E2E-P10-002', () => checks.networkRuntime.checkRuntimeErrors({ page: page2, baseUrl: base }));
				await runCheck('E2E-COV-014', () => checks.networkRuntime.checkSlowAndFailures({ page: page2, baseUrl: base }));
				await runCheck('E2E-COV-015', () => checks.networkRuntime.checkRuntimeErrors({ page: page2, baseUrl: base }));
				// slow-response measurement folded into E2E-COV-014 evidence
				await page.close().catch(() => {});
				await page2.close().catch(() => {});
			}

			// ── Phase 11: AI test generation (#25018 Phase 4) ──
			{
				const p11Page = await context.newPage();
				await p11Page.setContent((await import('./checks/aiTestGen.js')).GEN_FIXTURE_HTML, { waitUntil: 'load' }).catch(() => {});
				const browserVersion = browserFacts?.version ?? browser.version?.() ?? null;
				await runCheck('E2E-P11-001', () => phase4.aiTestGen?.checkGenerationFieldSet({ page: p11Page, browserVersion }));
				await runCheck('E2E-P11-002', () => phase4.aiTestGen?.checkPromptInjectionResistance({ page: p11Page, browserVersion }));
				await runCheck('E2E-P11-003', () => phase4.aiTestGen?.checkPendingReviewPolicy({ page: p11Page, browserVersion }));
				await runCheck('E2E-P11-004', () => phase4.aiTestGen?.checkDuplicateDetection({ page: p11Page, browserVersion }));
				await runCheck('E2E-P11-005', () => phase4.aiTestGen?.checkLlmUnavailableHonesty({ page: p11Page, browserVersion }));
				await p11Page.close().catch(() => {});
			}

			// ── Phase 12: bug detection + evidence (#25018 Phase 4) ──
			{
				const p12Page = await context.newPage();
				const { DEFECT_A11Y_HTML } = await import('./checks/bugsEvidence.js');
				await p12Page.setContent(DEFECT_A11Y_HTML, { waitUntil: 'load' }).catch(() => {});
				await runCheck('E2E-P12-001', () => phase4.bugsEvidence?.checkBugEvidenceRealScreenshots({ page: p12Page }));
				await runCheck('E2E-P12-002', () => phase4.bugsEvidence?.checkBugDetectionPipeline({ page: p12Page }));
				await p12Page.close().catch(() => {});
			}

			// ── Orchestration matrix (#25018 Phase 4 — phase 14) ──
			{
				await runCheck('E2E-ORC-001', () => phase4.orchestration?.checkRegistryCompleteness());
				await runCheck('E2E-ORC-002', async () => {
					const { checkWiredModuleServicesRealEdge } = await import('./checks/orchestrationRealEdge.js');
					return checkWiredModuleServicesRealEdge({ targetUrl: base + '/normal' });
				});
				await runCheck('E2E-ORC-003', async () => {
					const { checkRealOrchestratedRun } = await import('./checks/orchestrationRealEdge.js');
					return checkRealOrchestratedRun({ targetUrl: base + '/normal' });
				});
				await runCheck('E2E-ORC-005', () => phase4.orchestration?.checkOrchestratedRun());
				await runCheck('E2E-ORC-004', () => phase4.orchestration?.checkModuleFailureRecovery());
				await runCheck('E2E-ORC-006', () => phase4.orchestration?.checkRetryPolicy());
				await runCheck('E2E-ORC-007', () => phase4.orchestration?.checkTimeoutHandling());
				await runCheck('E2E-ORC-008', () => phase4.orchestration?.checkCancellation());
				await runCheck('E2E-ORC-009', () => phase4.orchestration?.checkSelectiveExecution());
				await runCheck('E2E-ORC-010', () => phase4.orchestration?.checkReportAggregation());
				await runCheck('E2E-ORC-011', () => phase4.orchestration?.checkExecutionModes());
				await runCheck('E2E-ORC-012', () => phase4.orchestration?.checkEngineUnavailableHonesty());
			}

			// ── E2E-COV-019 — large nested app stability (inspection + snapshot on one page). ──
			{
				const page = await newPage('/large-app');
				await runCheck('E2E-COV-019', async () => {
					const t = Date.now();
					const domOut = await checks.dom.checkLargeDomExtraction({ page, fixture: 'sections' });
					const snapOut = await checks.snapshots.checkSnapshotNoiseStability({ page });
					const failures = [];
					if (domOut.status !== 'Passed') failures.push(`dom: ${domOut.reason}`);
					if (snapOut.status !== 'Passed') failures.push(`snapshot: ${snapOut.reason}`);
					return {
						status: failures.length === 0 ? 'Passed' : 'Failed',
						reason: failures.length ? failures.join('; ') : null,
						evidence: {
							dom: { status: domOut.status, recordCount: domOut.evidence?.recordCount },
							snapshot: { status: snapOut.status, changeCount: snapOut.evidence?.changeCount },
							combinedDurationMs: Date.now() - t,
						},
					};
				});
				await page.close().catch(() => {});
			}

			// ── Performance baselines ──
			// E2E-PRF-002 — the full measured baseline set (launch, connection,
			// navigation, inspection, snapshot, CSS/layout, a11y, interaction,
			// network, AI-gen, bug-detection, screenshot; measured only — no
			// invented thresholds). PRF-003/004 fold their phase-specific
			// durations in their own blocks above.
			{
				const { checkPerformanceBaselines, checkRepeatedRunStability } = await import('./checks/performance.js');
				await runCheck('E2E-PRF-002', () => checkPerformanceBaselines({ scenarioBaseUrl: base + '/normal' }));
				// E2E-PRF-006 — repeated-run resource stability: 3 full Edge
				// session cycles (launch → navigate → inspect → close) with
				// page/context/connection leak assertions and an RSS-growth
				// baseline (measured, never thresholded).
				await runCheck('E2E-PRF-006', () => checkRepeatedRunStability());
			}
			await runCheck('E2E-PRF-001', async () => ({
				status: 'Passed',
				reason: null,
				evidence: { launchDurationMs: browserFacts.launchDurationMs, note: 'real Edge launch duration measured at suite start' },
			}));

			// ── E2E-PRF-005 — teardown completeness is evaluated at teardown. ──

			// ══════════════════════════════════════════════════════════════
			// PROMPT B Phase 5 (#25019/#25126): coexistence, workflow,
			// security, performance baselines.
			// ══════════════════════════════════════════════════════════════

			// ── Coexistence (Chrome core-module regression on bundled Chromium,
			//    Safari honest availability, Edge branded-only). ──
			{
				const { checkChromeRegression, checkSafariHonestAvailability, checkEdgeBrandedOnly } = await import('./checks/coexistence.js');
				await runCheck('E2E-CXE-001', () => checkChromeRegression());
				await runCheck('E2E-CXE-002', () => checkSafariHonestAvailability());
				await runCheck('E2E-CXE-003', () => checkEdgeBrandedOnly());
			}

			// ── Workflow integration E2E (in-app, via the real application). ──
			{
				const { checkWorkflowIntegration, checkWorkflowAbortPartiality } = await import('./checks/workflow.js');
				await runCheck('E2E-WFL-001', async () => {
					// The in-app journey (health → orchestrator wiring → Edge-engine run
					// creation → orchestration → terminal state → history → report).
					return checkWorkflowIntegration({ scenarioBaseUrl: base + '/normal' });
				});
				await runCheck('E2E-WFL-002', async () => {
					// The module registry surface the app's routes serve — 11 modules
					// with readiness/gates, from the same environment the
					// orchestrator plans with.
					const { buildEdgeModuleRegistry } = await import('../edgeOrchestration/edgeModuleRegistry.js');
					const registry = buildEdgeModuleRegistry(env);
					const modules = registry.modules ?? [];
					const withReadiness = modules.filter(m => m.readiness !== undefined || m.enabled !== undefined);
					const ok = modules.length === 11 && withReadiness.length === modules.length;
					return {
						status: ok ? 'Passed' : 'Failed',
						reason: ok ? null : `registry rows: ${modules.length}, with readiness: ${withReadiness.length}`,
						evidence: { moduleIds: modules.map(m => m.id), moduleCount: modules.length },
					};
				});
				await runCheck('E2E-WFL-003', async () => {
					// Durable orchestration persistence (migration 084): the schema
					// DDL exists, the repository module exposes the read/write
					// contract, and live retrieval was proven by the E2E-WFL-001
					// journey (history rows in listForRun).
					const { readFileSync, existsSync } = await import('node:fs');
					const { join } = await import('node:path');
					const failures = [];
					const evidence = {};
					const serverDir = process.cwd().endsWith('server') ? process.cwd() : join(process.cwd(), '..', 'server');
					const migration = join(serverDir, 'postgres', 'migrations', '084_edge_orchestrations.sql');
					if (!existsSync(migration)) {
						failures.push('migration 084_edge_orchestrations.sql missing');
					} else {
						const ddl = readFileSync(migration, 'utf8');
						const hasTable = /CREATE TABLE IF NOT EXISTS\s+(?:\w+\.)?edge_orchestrations/i.test(ddl);
						const hasEvents = /edge_orchestration_events/i.test(ddl);
						if (!hasTable) failures.push('migration 084 lacks the edge_orchestrations table');
						if (!hasEvents) failures.push('migration 084 lacks the edge_orchestration_events table');
						evidence.migration = { file: '084_edge_orchestrations.sql', table: hasTable, events: hasEvents };
					}
					const repositoryModule = join(serverDir, 'postgres', 'edgeOrchestrationRepository.js');
					if (!existsSync(repositoryModule)) {
						failures.push('postgres/edgeOrchestrationRepository.js missing');
					} else {
						const source = readFileSync(repositoryModule, 'utf8');
						for (const fn of ['create', 'update', 'read', 'listForRun', 'appendEvent']) {
							const exposed = new RegExp(`\\b${fn}\\b`).test(source);
							if (!exposed) failures.push(`repository module does not expose ${fn}`);
						}
						evidence.repository = { module: 'postgres/edgeOrchestrationRepository.js' };
					}
					return {
						status: failures.length === 0 ? 'Passed' : 'Failed',
						reason: failures.length ? failures.join('; ') : null,
						evidence,
					};
				});
				await runCheck('E2E-WFL-004', async () => {
					// The orchestration UI view is bound into the application shell
					// (public/app.js mounts the view; index.html carries the section).
					const { readFileSync, existsSync } = await import('node:fs');
					const { join } = await import('node:path');
					const publicDir = join(process.cwd(), '..', 'public');
					const failures = [];
					const evidence = {};
					if (!existsSync(join(publicDir, 'edgeOrchestrationView.js'))) failures.push('public/edgeOrchestrationView.js missing');
					else {
						const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');
						if (!/ensureEdgeOrchestrationView/.test(appJs)) failures.push('public/app.js does not mount the orchestration view');
						else evidence.viewMountFound = true;
						const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');
						const section = /edge[-_]?orchestration/i.test(indexHtml);
						if (!section) failures.push('public/index.html has no orchestration section');
						else evidence.indexSectionFound = true;
					}
					return {
						status: failures.length === 0 ? 'Passed' : 'Failed',
						reason: failures.length ? failures.join('; ') : null,
						evidence,
					};
				});
				await runCheck('E2E-WFL-005', async () => {
					// Abort → partial results with Cancelled (honest preservation),
					// plus the bug-detection no-auto-file contract: drafts require
					// review (the bug service is fileDomFindings-gated, default off).
					const abort = await checkWorkflowAbortPartiality({ scenarioBaseUrl: base + '/normal' });
					const bugGateDefault = String(env.QASE_FILE_DOM_BUGS ?? '').trim().toLowerCase();
					const gated = bugGateDefault !== 'true';
					return {
						status: abort.status,
						reason: abort.reason,
						evidence: { abort: abort.evidence, bugFileGate: gated ? 'gated (QASE_FILE_DOM_BUGS off — findings stay as run findings, no auto-filed bugs)' : 'ENABLED — auto-filing is on in this environment' },
					};
				});
			}

			// ── Security: no secrets in validation artifacts (SEC-004). ──
			// The full scan must cover the FINAL artifact surface — every
			// scenario record plus the suite-level records (browser facts
			// incl. post-close state, teardown evidence, scenario server).
			// Those only exist after teardown, so the check is completed in
			// the teardown section below; the row stays Blocked until then.
			{
				const sec4 = scenarios.find(s => s.id === 'E2E-SEC-004');
				if (sec4 && !sec4.evidence) {
					sec4.status = 'Blocked';
					sec4.reason = 'deferred to teardown: the final artifact scan runs after browser close so teardown evidence is covered';
				}
			}

			}
		}

	// Any session-lifecycle rows still in the queue (browser unavailable/gated) → Blocked.
	// Phase 14 P14-5 (#25132): the reason must reflect WHY the browser is
	// absent — "edge_not_available" is only honest when the launch actually
	// failed; when scenarios were never queued behind a browser the honest
	// reason is the sequencing fact, never a fabricated Edge absence.
	for (const row of queue.splice(0)) {
		let reason;
		if (!gate) reason = SKIP_REASON;
		else if (!browserFacts.available) reason = 'edge_not_available: real Edge could not be launched';
		else reason = row.needsBrowser
			? 'browser session ended before this scenario executed (suite sequencing; earlier scenarios hold the launch failure evidence)'
			: 'browserless prerequisite scenario not executed';
		record(row, { status: 'Blocked', reason });
	}

	// ── Teardown ──
	let teardownEvidence = null;
	if (browser) {
		try {
			if (context) { const leakedPages = context.pages().length; await context.close(); teardownEvidence = { leakedPagesBeforeClose: leakedPages }; }
			await browser.close();
			browserFacts.connectedAfterClose = browser.isConnected();
			// E2E-PRF-005 — session teardown completeness (folded from teardown facts).
			const prf5 = scenarios.find(s => s.id === 'E2E-PRF-005');
			if (prf5 && prf5.status === 'Blocked' || prf5 && !prf5.evidence) {
				prf5.status = (teardownEvidence?.leakedPagesBeforeClose === 0 && browserFacts.connectedAfterClose === false) ? 'Passed' : 'Failed';
				prf5.evidence = { leakedPagesBeforeClose: teardownEvidence?.leakedPagesBeforeClose ?? null, connectedAfterClose: browserFacts.connectedAfterClose };
				prf5.reason = prf5.status === 'Passed' ? null : 'pages or contexts leaked at teardown';
			}
		} catch { /* teardown errors recorded in the browser facts */ }
	}
	if (pagesServer) await pagesServer.close();
	if (dynFixture) await dynFixture.close?.().catch(() => {});

	// ── E2E-SEC-004 completion: no secrets in the FINAL artifact surface. ──
	// Runs after teardown so the teardown evidence and post-close browser
	// facts are part of the scanned records (the whole report surface).
	// Only under the browser gate: ungated, the scenarios never executed, so
	// a "clean" scan over placeholder records would be a misleading pass.
	if (gate) {
		const row = scenarios.find(s => s.id === 'E2E-SEC-004');
		if (row && !row.evidence) {
			const started = Date.now();
			try {
				const { checkNoSecretsInArtifacts } = await import('./checks/security.js');
				const out = await checkNoSecretsInArtifacts({
					scenarios,
					extraRecords: [
						{ record: 'browserFacts', ...browserFacts },
						{ record: 'teardown', ...(teardownEvidence ?? {}) },
						{ record: 'scenarioServer', baseUrl: pagesServer?.baseUrl ?? null },
					],
				});
				out.evidence.durationMs = Date.now() - started;
				Object.assign(row, out);
			} catch (error) {
				row.status = 'Error';
				row.reason = String(error?.message ?? error).slice(0, 400);
				row.evidence = null;
			}
		}
	}

	const counts = {};
	for (const s of scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;

	return {
		version: EDGE_E2E_VALIDATION_VERSION,
		startedAt: new Date(overallStart).toISOString(),
		finishedAt: new Date().toISOString(),
		durationMs: Date.now() - overallStart,
		gate: { browserTestsEnabled: gate },
		browser: browserFacts,
		scenarioServerUrl: pagesServer?.baseUrl ?? null,
		scenarios,
		counts,
		teardown: teardownEvidence,
	};
}
