/**
 * PROMPT B · Phase 1 (#25015) — REAL module services for the Edge
 * central-orchestration adapters.
 *
 * The PROMPT A controller/planner/session/persistence are real and tested;
 * the ONLY unwired seam was app.js passing `createEdgeModuleAdapters({
 * services: {} })` — every module then reported 'Not Supported' ("module …
 * has no implementation wired"). This factory maps each EDGE-01..EDGE-11
 * module id to a REAL implementation entry point, all of which already
 * exist and are individually tested:
 *
 *   EDGE-01  browser connection     edge/initialization.js runEdgeInitialization
 *   EDGE-02  DOM inspection         edge/domInspection.js runDomInspectionForEdge
 *   EDGE-03  shadow DOM + frames    edge/phase4Inspection.js runEdgePhase4Inspection
 *   EDGE-04  snapshots + changes    edge/snapshotService.js + snapshotCompare.js
 *   EDGE-05  CSS / layout           edge/phase6Inspection.js runEdgePhase6LayoutInspection
 *   EDGE-06  accessibility          edge/phase7Inspection.js runEdgePhase7A11yInspection
 *   EDGE-07  interaction            edge/interactionRunService.js
 *   EDGE-08  dynamic DOM            edgeDyn/runner.js runEdgeDynSuite
 *   EDGE-09  network / runtime      networkRuntime/executionEngine.js
 *   EDGE-10  AI test generation     qa/domTestGen/edgeJobs.js startEdgeGeneration
 *   EDGE-11  bug detection          qa/bugDetection/service.js detectForSession
 *
 * Honest failure contract (PROMPT B §"never fabricate"): a missing Edge
 * binary, a closed session, a missing dependency output → one of the 14
 * contract statuses (Blocked / Not Supported / Failed), never a fabricated
 * Passed. Each service returns the raw shape; the adapter (edgeModuleAdapters)
 * adds moduleId/startedAt; the controller validates via edgeContracts.
 *
 * All findings/candidates ride the EXISTING run store + artifact store
 * (services.runs / services.artifacts) — no new persistence, no duplicate
 * modules. Sessions are the orchestrator's SHARED Edge session (input.
 * sharedBrowser) — one browser per execution, page-changing modules take
 * the page lock (adapter's runWithLockPolicy), passive modules read-only.
 */
import { runEdgeInitialization } from '../edge/initialization.js';
import { createEdgeLaunchResolver } from '../edge/launchResolver.js';
import { runDomInspectionForEdge } from '../edge/domInspection.js';
import { runEdgePhase4Inspection } from '../edge/phase4Inspection.js';
import { createEdgeSnapshotService } from '../edge/snapshotService.js';
import { compareEdgeSnapshots } from '../edge/snapshotCompare.js';
import { runEdgePhase6LayoutInspection } from '../edge/phase6Inspection.js';
import { runEdgePhase7A11yInspection } from '../edge/phase7Inspection.js';
import { runEdgeDynSuite } from '../edgeDyn/runner.js';
import { executeNetworkRuntimeValidation } from '../networkRuntime/executionEngine.js';
import { startDynamicFixture } from '../dynamic/fixtures.js';
import { runBugDetection, phaseOutputsFromSession } from '../domIntelligence/bugDetection.js';
import { harvestEdgeChannels } from '../qa/bugDetection/edgeChannels.js';
import { SEVERITIES } from '../qa/findings.js';
import { resolveEdgeConnectionConfig } from '../edge/connectionConfig.js';
import { localBrowserEntry } from '../localBrowserRegistry.js';

export const EDGE_MODULE_SERVICES_VERSION = '1.0.0';

const nowIso = () => new Date().toISOString();

// Lazy playwright access (same pattern the rest of the codebase uses —
// the import only happens on a real EDGE-01 connection validation).
let chromiumModule = null;
async function require_chromium() {
	chromiumModule ??= await import('playwright');
	return chromiumModule;
}
const resolveEdgeConnectionConfigPublic = (env) => resolveEdgeConnectionConfig(env);
const localBrowserEntryPublic = (code) => localBrowserEntry(code);

/** Honest module output base — timestamps + mode always present (contract §7.2). */
function base(moduleId, status, fields = {}) {
	return {
		moduleId,
		status,
		startedAt: fields.startedAt ?? nowIso(),
		completedAt: fields.completedAt ?? nowIso(),
		executionMode: fields.executionMode ?? 'sequential',
		...fields,
	};
}

/** Map an implementation status string onto the 14-value contract vocabulary. */
function statusOf(implStatus) {
	const s = String(implStatus ?? '').toLowerCase();
	if (['completed', 'initialized', 'ready_for_next_phase'].includes(s)) return 'Passed';
	if (['partially completed', 'partially-completed', 'completed-with-failures'].includes(s)) return 'Partially Completed';
	if (['skipped'].includes(s)) return 'Skipped';
	if (['blocked'].includes(s)) return 'Blocked';
	if (['cancelled', 'aborted'].includes(s)) return 'Cancelled';
	if (['not supported', 'not-supported', 'not_supported', 'unsupported'].includes(s)) return 'Not Supported';
	return 'Failed';
}

function blockingReasonsOf(report) {
	const reasons = [];
	const push = (value) => { if (value) reasons.push(String(value).slice(0, 300)); };
	push(report?.reason);
	push(report?.status?.reasons?.[0]);
	push(report?.reasons?.[0]);
	push(report?.blockedChecks?.[0]?.reason);
	return reasons;
}

/**
 * @param {object} options
 *   services: the application services object from app.js — { runs (run
 *   store with commit), artifacts (artifact store), bugs, domTestGen,
 *   domIntelBugDetection, edgeLayer }. All optional: a missing service
 *   degrades to an honest 'Not Supported' from that module, never a crash.
 *   env: process environment (gates read per run).
 */
export function createEdgeModuleServices({ services = {}, env = process.env } = {}) {
	const runStore = services.runs ?? null;
	const artifactStore = services.artifacts ?? null;
	const bugs = services.bugs ?? null;
	const domTestGen = services.domTestGen ?? null;
	const domIntelBugDetection = services.domIntelBugDetection ?? null;

	const sharedPageOf = (input) => {
		const session = input?.sharedBrowser;
		const page = session?.page?.() ?? null;
		return page && !page.isClosed?.() && typeof page.evaluate === 'function' ? page : null;
	};

	/** A page on the shared session, creating one when the session has none yet (readOnly → ensurePage). */
	async function ensureSharedPage(input) {
		const session = input?.sharedBrowser;
		if (!session) return null;
		const existing = sharedPageOf(input);
		if (existing) return existing;
		if (typeof session.readOnly !== 'function') return null;
		try {
			return await session.readOnly(page => page) ?? null;
		} catch { return null; }
	}

	const sharedSessionFactsOf = (input) => {
		const session = input?.sharedBrowser;
		if (!session) return {};
		const facts = {};
		for (const key of ['browserName', 'browserVersion', 'browserChannel', 'edgeStrategy', 'headless']) {
			if (session[key] !== undefined && session[key] !== null) facts[key] = session[key];
		}
		return facts;
	};

	const runIdOf = (input) => input?.runId ?? null;

	/** Load the run session (for findings publication / bug-detection). */
	async function loadRun(input) {
		if (!runStore || typeof runStore.get !== 'function') return null;
		const runId = runIdOf(input);
		if (!runId) return null;
		try { return await runStore.get(runId); } catch { return null; }
	}

	// ── EDGE-01: browser connection ──────────────────────────────
	// The shared session is ALREADY live (the controller launches it before
	// any module runs). EDGE-01 (a) navigates the shared session to the
	// execution target — the modules' shared page — under the page lock, and
	// (b) validates the connection honestly: the real launch resolver
	// (channel → registry executable → honest BLOCKED), capability
	// detection, cleanup — plus the session facts the orchestration session
	// actually captured.
	async function edge01BrowserConnection(input) {
		const startedAt = nowIso();
		const session = input?.sharedBrowser;
		let navigation = null;
		if (session && typeof session.navigate === 'function') {
			try {
				navigation = await session.navigate(input.targetUrl, 'EDGE-01');
			} catch (error) {
				navigation = { ok: false, error: String(error?.message ?? error).slice(0, 300) };
			}
		}
		const launchResolver = createEdgeLaunchResolver({
			configResolver: () => resolveEdgeConnectionConfigPublic(env),
			// PROMPT C · C4 (#25049): require_chromium() is ASYNC (lazy import).
			// The previous synchronous destructuring made `chromium` undefined
			// and every real launch failed with "Cannot read properties of
			// undefined (reading 'launch')" — EDGE-01 then reported Blocked
			// even though the shared session was live and navigation OK.
			// Real root-cause fix: await the module before launching.
			channelLauncher: async ({ channel, headless, args }) => {
				const { chromium } = await require_chromium();
				return chromium.launch({ channel, headless, args });
			},
			executableLauncher: async ({ executablePath, headless, args }) => {
				const { chromium } = await require_chromium();
				return chromium.launch({ executablePath, headless, args });
			},
			registryEntry: (code) => localBrowserEntryPublic(code),
			logger: { event: () => {}, error: () => {} },
		});
		const init = await runEdgeInitialization({ env, launcher: launchResolver });
		const status = statusOf(init.status);
		const fields = {
			startedAt,
			completedAt: nowIso(),
			summary: `Edge initialization ${init.status}; orchestration session ${session ? 'live' : 'absent'}; navigation ${navigation?.ok ? 'ok' : 'failed'}.`,
			navigation,
			browser: init.browser ?? null,
			capabilityDetection: init.capabilityDetection ?? null,
			...((init.errors?.length) ? { errors: init.errors.map(e => String(e.reason ?? e)).slice(0, 5) } : {}),
			skippedChecks: status === 'Passed' ? [] : blockingReasonsOf(init),
			diagnostics: { initialization: init },
			...(session ? {
				sessionFacts: {
					sessionId: session.sessionId ?? null,
					engineId: session.engineId ?? 'edge',
					browserName: session.browserName ?? 'Microsoft Edge',
					channel: session.channel ?? null,
					browserVersion: session.browserVersion ?? null,
					headless: session.headless ?? null,
					health: typeof session.healthStatus === 'function' ? session.healthStatus() : (session.health ?? null),
				},
			} : { warnings: ['No shared orchestration session was supplied to EDGE-01.'] }),
		};
		return base('EDGE-01', status, fields);
	}

	// ── EDGE-02: DOM inspection (passive read, shared page) ──────
	async function edge02DomInspection(input) {
		const startedAt = nowIso();
		const page = await ensureSharedPage(input);
		if (!page) {
			return base('EDGE-02', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'page', reason: 'No live shared Edge page for DOM inspection.' }],
				summary: 'DOM inspection blocked: no shared session page.',
			});
		}
		const session = input.sharedBrowser;
		const report = await runDomInspectionForEdge({
			page,
			sessionId: session.sessionId ?? null,
			sessionInfo: sharedSessionFactsOf(input),
			signal: input.cancellation ?? null,
		});
		const status = statusOf(report.status?.inspectionStatus ?? report.status);
		return base('EDGE-02', status, {
			startedAt,
			inspection: report,
			summary: `DOM inspection ${report.status?.inspectionStatus ?? 'unknown'}: ${report.counts?.inspected ?? 0} elements inspected.`,
			...((report.errors?.length) ? { errors: report.errors.slice(0, 5).map(e => e.message) } : {}),
			findings: [],
		});
	}

	// ── EDGE-03: shadow DOM + frames (passive read) ──────────────
	async function edge03ShadowFrames(input) {
		const startedAt = nowIso();
		const page = await ensureSharedPage(input);
		if (!page) {
			return base('EDGE-03', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'page', reason: 'No live shared Edge page for shadow/frames inspection.' }],
				summary: 'Shadow DOM + frames blocked: no shared session page.',
			});
		}
		const session = input.sharedBrowser;
		const report = await runEdgePhase4Inspection({
			page,
			sessionId: session.sessionId ?? null,
			sessionInfo: sharedSessionFactsOf(input),
		});
		const status = statusOf(report.status);
		return base('EDGE-03', status, {
			startedAt,
			inspection: report,
			summary: `Shadow/frames inspection ${report.status}: hierarchy ${(report.phase4?.hierarchy?.counts?.inspected ?? 0)} element(s).`,
			// Closed shadow roots and cross-origin frames are reported honestly
			// INSIDE the report (INACCESSIBLE_CLOSED_SHADOW_ROOT etc.) — surfaced
			// as blocked checks without failing the module.
			blockedChecks: (report.reasons ?? []).map(reason => ({ check: 'phase4-aggregate', reason })),
			findings: [],
		});
	}

	// ── EDGE-04: snapshot + change detection (page-changing, locked) ──
	async function edge04Snapshots(input) {
		const startedAt = nowIso();
		const page = await ensureSharedPage(input);
		if (!page) {
			return base('EDGE-04', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'page', reason: 'No live shared Edge page for snapshots.' }],
				summary: 'Snapshot/change detection blocked: no shared session page.',
			});
		}
		const session = input.sharedBrowser;
		const snapshotService = createEdgeSnapshotService({
			page,
			sessionId: session.sessionId ?? null,
			sessionInfo: sharedSessionFactsOf(input),
		});
		const initial = await snapshotService.capture({ trigger: 'initial' });
		if (initial?.snapshotStatus === 'failed') {
			return base('EDGE-04', 'Failed', {
				startedAt,
				errors: [initial.reason ?? 'The initial snapshot capture failed.'],
				summary: 'Snapshot capture failed.',
			});
		}
		// Controlled modification on the shared page, then a second capture —
		// change detection needs a real modification to observe (PROMPT B §6:
		// initial snapshot, controlled modification, updated snapshot, compare).
		let modification = null;
		try {
			modification = await page.evaluate(() => {
				const host = document.body ?? document.documentElement;
				if (!host) return { applied: false, reason: 'no body' };
				const marker = document.createElement('qase-orch-snap');
				marker.setAttribute('data-marker', 'edge-04-change-detection');
				marker.textContent = 'Edge orchestration snapshot comparison marker';
				host.appendChild(marker);
				return { applied: true, selector: 'qase-orch-snap' };
			});
			await page.waitForTimeout(150).catch(() => {});
		} catch (error) {
			modification = { applied: false, reason: String(error?.message ?? error).slice(0, 200) };
		}
		const current = await snapshotService.capture({ trigger: 'manual' });
		const comparison = compareEdgeSnapshots({
			previous: initial,
			current,
			mode: 'previous-current',
			context: { runId: runIdOf(input), sessionId: session.sessionId ?? null },
		});
		const status = comparison?.status === 'failed' ? 'Failed'
			: comparison?.status === 'blocked' ? 'Blocked'
			: 'Passed';
		// Cleanup: remove the marker so later modules see a clean page.
		try { await page.evaluate(() => document.querySelectorAll('qase-orch-snap').forEach(el => el.remove())); } catch { /* best-effort */ }
		return base('EDGE-04', status, {
			startedAt,
			snapshots: { initial: initial?.snapshotId ?? null, current: current?.snapshotId ?? null, modification },
			comparison,
			summary: `Snapshot pair captured; comparison ${comparison?.status}; ${(comparison?.changes?.length ?? 0)} change(s).`,
			...((comparison?.reason) ? { warnings: [comparison.reason] } : {}),
			findings: [],
		});
	}

	// ── EDGE-05: CSS / layout (passive read) ─────────────────────
	async function edge05CssLayout(input) {
		const startedAt = nowIso();
		const page = await ensureSharedPage(input);
		if (!page) {
			return base('EDGE-05', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'page', reason: 'No live shared Edge page for CSS/layout analysis.' }],
				summary: 'CSS/layout analysis blocked: no shared session page.',
			});
		}
		const session = input.sharedBrowser;
		const run = await loadRun(input);
		const report = await runEdgePhase6LayoutInspection({
			page,
			session: run ?? { id: runIdOf(input) ?? 'edge-orchestration', mode: 'edge' },
			runStore,
			artifactStore,
			env,
			signal: input.cancellation ?? null,
		});
		const status = statusOf(report.status);
		return base('EDGE-05', status, {
			startedAt,
			inspection: report,
			summary: `Layout analysis ${report.status}: ${(report.phase6?.layout?.findings?.length ?? 0)} finding(s).`,
			...((report.reason) ? { warnings: [report.reason] } : {}),
			findings: [],
		});
	}

	// ── EDGE-06: accessibility (passive read) ─────────────────────
	async function edge06Accessibility(input) {
		const startedAt = nowIso();
		const page = await ensureSharedPage(input);
		if (!page) {
			return base('EDGE-06', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'page', reason: 'No live shared Edge page for accessibility analysis.' }],
				summary: 'Accessibility analysis blocked: no shared session page.',
			});
		}
		const session = input.sharedBrowser;
		const run = await loadRun(input);
		const report = await runEdgePhase7A11yInspection({
			page,
			session: run,
			runStore,
			artifactStore,
			projectId: input.projectId ?? '',
			runId: runIdOf(input) ?? '',
			signal: input.cancellation ?? null,
		});
		const status = statusOf(report.status);
		// Phase 3 (#25116): EDGE-06 a11y findings now ROUTE to the bug-detection
		// harvest (EDGE-11) instead of dying in the module output. The rows are
		// the a11y engine's candidate INPUT shape (toCandidateInput semantics:
		// detector 'a11y.<rule>', category 'accessibility', data.key pinned to
		// the engine's a11y fingerprint with ignoreSelector — the same merge key
		// the QA executor path uses, so an Edge a11y finding and a QA-executor
		// finding for the same defect collapse to one row in the spine's
		// mergeCandidates). normalizePhaseFinding re-wraps them through
		// candidate(); merge/dedupe is the spine's job. Shaped honestly from
		// the scan's findings — never invented.
		const a11yRows = (report.phase7?.findings ?? []).map(f => ({
			source: 'a11y',
			detector: f?.detector ?? (f?.rule ? `a11y.${f.rule}` : 'a11y.edge-phase7'),
			category: 'accessibility',
			severity: SEVERITIES.includes(f?.severity) ? f.severity : 'medium',
			confidence: Number.isFinite(Number(f?.confidence)) ? Number(f.confidence) : 0.7,
			title: f?.title ?? f?.rule ?? 'accessibility finding',
			url: f?.url ?? report.phase7?.scan?.url ?? null,
			selector: f?.selector ?? f?.element?.cssSelector ?? undefined,
			actual: f?.actual ?? undefined,
			expected: f?.expected ?? undefined,
			evidence: f?.evidence ?? undefined,
			fix: f?.fix ?? undefined,
			element: f?.element ? {
				tag: f.element.tag, role: f.element.role,
				accessibleName: String(f.element.accessibleName ?? '').slice(0, 120),
				selector: f.element.cssSelector || undefined,
				xpath: f.element.xpathSelector || undefined,
				fingerprint: f.element.domFingerprint,
				rect: f.element.rect ?? undefined,
				visibility: f.element.visibilityState
			} : undefined,
			// QA dedupe key: the engine's a11y fingerprint (already includes
			// the DOM element fingerprint + rule + URL), selector excluded.
			data: {
				...(f?.data ?? {}),
				key: f?.fingerprint ?? f?.data?.a11yFingerprint ?? `${f?.detector ?? f?.rule}|${f?.element?.domFingerprint ?? 'unmapped'}`,
				ignoreSelector: true,
			},
		})).filter(row => row.detector && row.title);
		if (a11yRows.length) {
			run.domIntelPhaseReports = { ...(run.domIntelPhaseReports ?? {}), edgeA11y: [{ findings: a11yRows }] };
		}
		return base('EDGE-06', status, {
			startedAt,
			inspection: report,
			summary: `A11y scan ${report.status}: ${(report.phase7?.findings?.length ?? 0)} finding(s).`,
			...((report.reason) ? { warnings: [report.reason] } : {}),
			findings: [],
		});
	}

	// ── EDGE-07: interaction testing ──────────────────────────────
	// The Phase 08 interaction run service launches its own session by design
	// (page-changing, own cleanup contract). The orchestration adapter keeps
	// the module honest: it runs the service in 'full-scan' mode against the
	// execution target URL using the layer passed at wiring time.
	async function edge07Interaction(input) {
		const startedAt = nowIso();
		const layer = services.edgeLayer ?? null;
		const interactionRun = services.edgeInteractionRun ?? null;
		if (!layer || !interactionRun || typeof interactionRun.run !== 'function') {
			return base('EDGE-07', 'Not Supported', {
				startedAt,
				skippedChecks: [{ check: 'interaction-run-service', reason: 'The Edge interaction run service is not wired (layer or service unavailable).' }],
				summary: 'Interaction testing not supported: no interaction run service.',
			});
		}
		const report = await interactionRun.run({
			mode: 'full-scan',
			targetUrl: input.targetUrl,
		}).catch(error => ({ ok: false, status: 'failed', reason: String(error?.message ?? error).slice(0, 300) }));
		const status = report?.ok
			? (report.status === 'initialized' ? 'Passed' : statusOf(report.status))
			: (report?.status === 'blocked' ? 'Blocked' : 'Failed');
		return base('EDGE-07', status, {
			startedAt,
			interaction: report?.data ?? report ?? null,
			summary: `Interaction run ${report?.status ?? 'unknown'}: ${report?.data?.summary?.total ?? 0} step(s), ${report?.data?.summary?.byStatus?.Failed ?? 0} failure(s).`,
			...((report?.reason) ? { errors: [report.reason] } : {}),
			findings: [],
		});
	}

	// ── EDGE-08: dynamic DOM (page-changing, own pages, fixture) ──
	async function edge08Dynamic(input) {
		const startedAt = nowIso();
		const session = input?.sharedBrowser;
		const browser = session?.browser?.() ?? null;
		if (!browser || typeof browser.newPage !== 'function') {
			return base('EDGE-08', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'browser', reason: 'No live shared Edge browser handle for the dynamic suite.' }],
				summary: 'Dynamic DOM suite blocked: no shared browser.',
			});
		}
		let fixture = null;
		const openPages = new Set();
		const openPage = async (url) => {
			const page = await browser.newPage();
			openPages.add(page);
			const log = { responses: [], pageErrors: [], requestStartedAt: new Map() };
			page.on('request', r => log.requestStartedAt.set(r, Date.now()));
			page.on('pageerror', e => log.pageErrors.push({ message: String(e?.message ?? e), ts: Date.now() }));
			page.on('response', r => log.responses.push({
				url: r.url(), status: r.status(), method: r.request().method(),
				resourceType: r.request().resourceType(), ts: Date.now(),
				requestStartedAt: log.requestStartedAt.get(r) ?? undefined,
			}));
			await page.goto(url, { waitUntil: 'load' }).catch(() => {});
			return { page, log };
		};
		try {
			fixture = await startDynamicFixture();
			const report = await runEdgeDynSuite({
				session: { id: runIdOf(input) ?? 'edge-orchestration', runId: runIdOf(input), projectId: input.projectId ?? null },
				openPage,
				browser,
				runStore,
				artifactStore,
				env,
				fixture,
				signal: input.cancellation ?? null,
			});
			const status = statusOf(report.status);
			return base('EDGE-08', status, {
				startedAt,
				dynamic: report,
				summary: `Dynamic DOM suite ${report.status}: ${report.summary?.completed ?? 0}/${report.summary?.subcategories ?? 0} subcategories, ${report.summary?.findings ?? 0} finding(s).`,
				findings: [],
			});
		} catch (error) {
			return base('EDGE-08', 'Failed', {
				startedAt, errors: [String(error?.message ?? error).slice(0, 300)],
				summary: 'The dynamic DOM suite failed.',
			});
		} finally {
			await fixture?.close?.().catch(() => {});
			for (const page of openPages) await page.close().catch(() => {});
		}
	}

	// ── EDGE-09: network + runtime validation ─────────────────────
	// The QA engine's network cycle launches its own dedicated Edge browser
	// by design (#24926). The orchestration adapter mirrors that contract:
	// one dedicated page from the SHARED browser is used so the module
	// stays on the orchestration session (shared-session convergence,
	// registry note), with CDP from that page's own context.
	async function edge09NetworkRuntime(input) {
		const startedAt = nowIso();
		const session = input?.sharedBrowser;
		const browser = session?.browser?.() ?? null;
		if (!browser) {
			return base('EDGE-09', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'browser', reason: 'No live shared Edge browser handle for network/runtime validation.' }],
				summary: 'Network/runtime validation blocked: no shared browser.',
			});
		}
		let page = null;
		try {
			const opened = await browser.newPage();
			page = opened;
			const log = { responses: [], pageErrors: [], console: [], requestStartedAt: new Map() };
			page.on('request', r => log.requestStartedAt.set(r, Date.now()));
			page.on('pageerror', e => log.pageErrors.push({ message: String(e?.message ?? e), ts: Date.now() }));
			page.on('console', msg => { if (msg.type() === 'error') log.console.push({ text: msg.text(), ts: Date.now() }); });
			page.on('response', r => log.responses.push({ url: r.url(), status: r.status(), ts: Date.now() }));
			await page.goto(input.targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
			const run = await loadRun(input);
			const report = await executeNetworkRuntimeValidation({
				page,
				log,
				chromeSession: () => page.context().newCDPSession(page),
				session: run ?? { id: runIdOf(input) ?? 'edge-orchestration' },
				sessionId: runIdOf(input) ?? null,
				runStore,
				artifactStore,
				env,
				signal: input.cancellation ?? null,
				networkRuntimeRequest: { mode: 'runtime-only' },
			});
			const status = report?.status === 'invalid' ? 'Invalid' : statusOf(report.status);
			return base('EDGE-09', status, {
				startedAt,
				networkRuntime: report,
				summary: `Network/runtime cycle ${report?.status ?? 'unknown'}: ${report?.summary?.findings ?? 0} finding candidate(s).`,
				...((report?.error) ? { errors: [report.error] } : {}),
				findings: [],
			});
		} catch (error) {
			return base('EDGE-09', 'Failed', {
				startedAt, errors: [String(error?.message ?? error).slice(0, 300)],
				summary: 'Network/runtime validation failed.',
			});
		} finally {
			await page?.close().catch(() => {});
		}
	}

	// ── EDGE-10: AI test generation (no browser session required) ─
	async function edge10AiTestGeneration(input) {
		const startedAt = nowIso();
		const edgeJobs = domTestGen?.edgeJobs ?? null;
		if (!edgeJobs || typeof edgeJobs.startEdgeGeneration !== 'function') {
			return base('EDGE-10', 'Not Supported', {
				startedAt,
				skippedChecks: [{ check: 'edge-jobs', reason: 'The Edge AI test-generation job runner is not wired (domTestGen unavailable).' }],
				summary: 'AI test generation not supported: no edge job runner.',
			});
		}
		const run = await loadRun(input);
		if (!run) {
			return base('EDGE-10', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'run', reason: `Run ${runIdOf(input)} could not be loaded for generation context.` }],
				summary: 'AI test generation blocked: run session unavailable.',
			});
		}
		// Audits: prior module outputs from THIS execution, where available —
		// the generation context reads session data; dependency outputs are
		// passed as audits when the controller exposes them.
		const audits = [];
		const dependencyOutputs = input?.dependencyOutputs ?? {};
		for (const moduleId of ['EDGE-02', 'EDGE-03']) {
			const dep = dependencyOutputs[moduleId];
			if (dep?.inspection) audits.push({ moduleId, report: dep.inspection });
		}
		const result = await edgeJobs.startEdgeGeneration({ session: run, audits, signal: input.cancellation ?? null });
		const state = String(result?.state ?? 'failed');
		const status = state === 'completed' ? 'Passed'
			: state === 'failed' ? 'Failed'
			: state === 'cancelled' ? 'Cancelled'
			: 'Partially Completed';
		return base('EDGE-10', status, {
			startedAt,
			generation: { jobId: result?.jobId ?? null, state, view: result?.view ?? null },
			summary: `Edge AI generation ${state}: ${result?.view?.result?.cases?.length ?? 0} case(s) (model spend gated by the approval policy — no auto-execution).`,
			findings: [],
		});
	}

	// ── EDGE-11: bug detection (no browser session required) ──────
	async function edge11BugDetection(input) {
		const startedAt = nowIso();
		if (!runStore || typeof runStore.commit !== 'function') {
			return base('EDGE-11', 'Not Supported', {
				startedAt,
				skippedChecks: [{ check: 'run-store', reason: 'No run store for finding publication.' }],
				summary: 'Bug detection not supported: no run store.',
			});
		}
		const run = await loadRun(input);
		if (!run) {
			return base('EDGE-11', 'Blocked', {
				startedAt, blockedChecks: [{ check: 'run', reason: `Run ${runIdOf(input)} could not be loaded for bug detection.` }],
				summary: 'Bug detection blocked: run session unavailable.',
			});
		}
		// Harvest the Edge channels from prior module outputs of THIS
		// execution onto the run's phase reports (the same harvest the QA
		// engine performs after its cycles), then run the detection spine.
		const dependencyOutputs = input?.dependencyOutputs ?? {};
		try {
			run.domIntelPhaseReports ??= {};
			const channels = { networkRuntime: [], edgeDynamic: [], structural: [] };
			const netDep = dependencyOutputs['EDGE-09'];
			if (netDep?.networkRuntime?.steps?.length) channels.networkRuntime.push(netDep.networkRuntime);
			const dynDep = dependencyOutputs['EDGE-08'];
			if (dynDep?.dynamic) channels.edgeDynamic.push(dynDep.dynamic);
			const domDep = dependencyOutputs['EDGE-02'];
			if (domDep?.inspection) channels.structural.push(domDep.inspection);
			if (channels.networkRuntime.length || channels.edgeDynamic.length || channels.structural.length) {
				const harvested = harvestEdgeChannels({ domIntelPhaseReports: channels }, { runId: run.id });
				if (Object.keys(harvested).length) {
					run.domIntelPhaseReports = { ...run.domIntelPhaseReports, ...harvested };
				}
			}
		} catch { /* harvest is best-effort, never module-altering */ }
		const phaseOutputs = phaseOutputsFromSession({ session: run, bridges: {}, reports: run.domIntelPhaseReports ?? {} });
		const result = await runBugDetection({
			phaseOutputs,
			session: run,
			runStore,
			bugService: bugs,
			runId: run.id,
		});
		const status = statusOf(result.status);
		return base('EDGE-11', status, {
			startedAt,
			bugDetection: result,
			summary: `Bug detection ${result.status}: ${result.findings ?? 0} finding(s) published, ${result.reviewRequired ?? 0} routed to review (Option A — no auto-created bugs).`,
			...((result.errors?.length) ? { errors: result.errors.slice(0, 5) } : {}),
			findings: [],
		});
	}

	const services_ = {
		'EDGE-01': edge01BrowserConnection,
		'EDGE-02': edge02DomInspection,
		'EDGE-03': edge03ShadowFrames,
		'EDGE-04': edge04Snapshots,
		'EDGE-05': edge05CssLayout,
		'EDGE-06': edge06Accessibility,
		'EDGE-07': edge07Interaction,
		'EDGE-08': edge08Dynamic,
		'EDGE-09': edge09NetworkRuntime,
		'EDGE-10': edge10AiTestGeneration,
		'EDGE-11': edge11BugDetection,
	};

	return {
		version: EDGE_MODULE_SERVICES_VERSION,
		/** The service map consumed by createEdgeModuleAdapters({ services }). */
		services: services_,
		/** Test/diagnostic access (frozen view). */
		moduleIds: Object.freeze(Object.keys(services_)),
	};
}
