/**
 * Edge orchestration shared browser session (PROMPT A §6, ticket #24972).
 *
 * ONE branded Microsoft Edge browser per orchestrated execution, created
 * through the existing `createQaBrowser` runtime (engine 'edge'), never a
 * second browser and never a Chromium substitution. Carries the §6.1 shared
 * context fields. Modules share this session; only the session's owner
 * (controller cleanup) closes it. A second execution for the same runId
 * while one is live is rejected as a duplicate.
 */
import { randomUUID } from 'node:crypto';
import { createEdgePageLock } from './edgePageLock.js';

export const EDGE_SESSION_VERSION = '1.0.0';

const activeByRun = new Map(); // runId -> { executionId, session }

export function createEdgeSessionManager(options = {}) {
	const log = options.log ?? (() => {});
	// Injectable launch path — production uses createQaBrowser; tests mock it.
	const launchBrowser = options.launchBrowser ?? null;
	const sessionRegistry = options.sessionRegistry ?? activeByRun;

	async function launch(executionId, config) {
		const {
			runId, sessionId = null, projectId = null, targetUrl,
			engine = 'edge', channel = 'msedge', headless = true,
			viewport = { width: 1280, height: 720 }, env = process.env,
		} = config ?? {};
		if (!executionId) throw new Error('launch: executionId required');
		if (!runId) throw new Error('launch: runId required');
		if (!targetUrl) throw new Error('launch: targetUrl required');
		if (engine !== 'edge') throw new Error(`launch: the Edge orchestration session only supports engine 'edge' (got '${engine}')`);

		// Duplicate-execution guard (§18): one live orchestrated Edge session per run.
		const existing = sessionRegistry.get(runId);
		if (existing && existing.session && !existing.session.isClosed?.()) {
			throw Object.assign(
				new Error(`an orchestrated Edge execution is already active for run ${runId} (execution ${existing.executionId}) — duplicate rejected`),
				{ code: 'DUPLICATE_EXECUTION', activeExecutionId: existing.executionId },
			);
		}

		// Probe + launch the single branded Edge via the existing runtime.
		let browser = null;
		let launchFacts = null;
		let profileOfLaunch = null;
		if (launchBrowser) {
			// P13-3 (#24991, spec step 4): the channel pin rides the launch
			// config so the production closure can resolve the P13-2 channel
			// (config.channel; absent = env default 'msedge').
			const outcome = await launchBrowser({ executionId, runId, engine: 'edge', headless, env, config: { ...config, channel } });
			if (outcome?.unavailable) {
				throw Object.assign(new Error(outcome.reason ?? 'The branded Microsoft Edge browser is not available.'), { code: 'ENGINE_UNAVAILABLE' });
			}
			browser = outcome.browser;
			launchFacts = outcome.facts ?? null;
			profileOfLaunch = outcome.facts?.profile ?? outcome.profile ?? null;
		} else {
			throw new Error('launch: no launchBrowser implementation injected (production wiring in the controller)');
		}

		const lock = createEdgePageLock({
			log: entry => log({ ...entry, executionId, runId }),
			healthCheck: () => !isClosed(),
		});

		let page = null;
		const openedPages = new Set();
		const state = {
			sessionId, executionId, runId, projectId, targetUrl,
			engineId: 'edge', browserName: 'Microsoft Edge', channel,
			headless, viewport,
			browserVersion: launchFacts?.version ?? null,
			os: launchFacts?.os ?? process.platform,
			executablePath: launchFacts?.executablePath ?? null,
			initializedAt: new Date().toISOString(),
			health: 'connected',
			currentPageUrl: null,
			navigationState: 'idle',
		};

		const pageLike = (p) => ({
			page: p,
			url: () => state.currentPageUrl,
		});

		async function ensurePage() {
			if (page && !page.isClosed?.()) return page;
			// #25015: production wiring launches through createQaBrowser, whose
			// wrapper exposes openPage(profile) → { page, log } with the FULL
			// observation hooks (network, console, pageerror) — the same surface
			// the QA engine consumes. A raw Playwright browser (tests) exposes
			// newPage() directly. Both are supported; neither is fabricated.
			if (typeof browser.openPage === 'function') {
				const opened = await browser.openPage(profileOfLaunch ?? {});
				page = opened.page ?? opened;
			} else if (typeof browser.newPage === 'function') {
				page = await browser.newPage();
			} else {
				throw new Error('the shared browser exposes neither openPage nor newPage');
			}
			openedPages.add(page);
			if (page.once) {
				page.once('close', () => openedPages.delete(page));
			}
			return page;
		}

		function isClosed() {
			if (browser?.isClosed?.()) return true;
			if (browser && typeof browser.isConnected === 'function') return !browser.isConnected();
			return false;
		}

		const session = {
			...state,
			version: EDGE_SESSION_VERSION,
			lock,

			page: () => page,

			/**
			 * #25015 (PROMPT B Phase 1): the underlying shared browser handle
			 * for modules that need browser-level operations (newPage for the
			 * dynamic suite's per-route pages, the network cycle's dedicated
			 * page). Read-only exposure — modules must NEVER close the shared
			 * browser (only the owner's close() may).
			 */
			browser: () => browser,

			async navigate(url, moduleId) {
				const target = url ?? state.targetUrl;
				return lock.withPageLock(moduleId ?? 'EDGE-01', async () => {
					const p = await ensurePage();
					state.navigationState = 'navigating';
					try {
						await p.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
						state.currentPageUrl = target;
						state.navigationState = 'idle';
						return { ok: true, url: target };
					} catch (error) {
						state.navigationState = 'idle';
						return { ok: false, url: target, error: String(error?.message ?? error) };
					}
				}, { purpose: 'navigation' });
			},

			/** Read-only ops: run WITHOUT the page lock (§6.4). */
			async readOnly(fn) {
				return fn(await ensurePage());
			},

			healthStatus() {
				if (isClosed()) {
					if (state.health !== 'disconnected') {
						state.health = 'disconnected';
						log({ event: 'edge-session-disconnected', executionId, runId, detectedAt: new Date().toISOString() });
					}
					return 'disconnected';
				}
				return state.health;
			},

			healthCheck() {
				const status = session.healthStatus();
				if (status === 'disconnected') lock.reclaimIfDead();
				return status;
			},

			/**
			 * Recovery: relaunch ONCE, honestly. Preserves state fields; a
			 * failed relaunch leaves the session marked disconnected with the
			 * recorded reason — never a fake browser.
			 */
			async recover() {
				if (state.recoveryAttempted) {
					return { recovered: false, reason: 'recovery already attempted once for this session — honest failure' };
				}
				state.recoveryAttempted = true;
				try {
					await closeBrowser();
					const outcome = await launchBrowser({ executionId, runId, engine: 'edge', headless: state.headless, env: process.env, config: { targetUrl: state.targetUrl } });
					if (outcome?.unavailable) throw new Error(outcome.reason ?? 'relaunch unavailable');
					browser = outcome.browser;
					if (launchFacts && outcome.facts) launchFacts = outcome.facts;
					page = null;
					openedPages.clear();
					state.health = 'reconnected';
					log({ event: 'edge-session-recovered', executionId, runId });
					return { recovered: true };
				} catch (error) {
					state.health = 'disconnected';
					state.recoveryError = String(error?.message ?? error);
					log({ event: 'edge-session-recovery-failed', executionId, runId, error: state.recoveryError });
					return { recovered: false, reason: state.recoveryError };
				}
			},

			contextSnapshot() {
				return {
					...state,
					sessionId: state.sessionId,
					executionId,
					runId,
					pageOpen: Boolean(page && !page.isClosed?.()),
					openPageCount: openedPages.size,
					lockOwner: lock.currentOwner(),
					lockQueue: lock.queueLength(),
				};
			},

			/** Owner-only close; module code never closes the shared session. */
			async close(ownerToken) {
				if (ownerToken !== executionId) {
					throw Object.assign(new Error('close: only the session owner (the execution controller) may close the shared Edge session'), { code: 'NOT_SESSION_OWNER' });
				}
				const closeResult = await closeBrowser();
				lock.drain('session closed');
				if (sessionRegistry.get(runId)?.executionId === executionId) sessionRegistry.delete(runId);
				return closeResult;
			},
		};

		async function closeBrowser() {
			if (!browser) return { closed: true, note: 'no browser was launched' };
			try {
				if (typeof browser.close === 'function') await browser.close();
				state.health = 'closed';
				log({ event: 'edge-session-closed', executionId, runId });
				return { closed: true };
			} catch (error) {
				// Cleanup failure is RECORDED, never silent.
				const reason = String(error?.message ?? error);
				state.cleanupError = reason;
				log({ event: 'edge-session-close-failed', executionId, runId, error: reason });
				return { closed: false, error: reason };
			}
		}

		sessionRegistry.set(runId, { executionId, session });
		log({ event: 'edge-session-launched', executionId, runId, channel, version: launchFacts?.version ?? null });
		return session;
	}

	return {
		version: EDGE_SESSION_VERSION,
		launch,
		activeFor: (runId) => {
			const entry = sessionRegistry.get(runId);
			return entry ? { executionId: entry.executionId, stillLive: !entry.session.healthCheck ? true : entry.session.healthCheck() !== 'closed' } : null;
		},
		activeExecutionFor: (runId) => sessionRegistry.get(runId)?.executionId ?? null,
	};
}

export function newExecutionId() {
	return `edge-exec-${randomUUID().slice(0, 8)}`;
}
