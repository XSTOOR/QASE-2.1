/**
 * Safari DOM Intelligence Engine — browser adapter
 * (Safari 00 ticket #23196; Prompt 00 Phase 02 §3.1).
 *
 * The dedicated Safari integration layer entry point. Every operation is
 * capability-gated and returns structured results with honest statuses.
 * NOT wired into QA/SQA/Founder pipelines — default-off during
 * initialization (QASE_SAFARI_ENABLED, unset = off).
 */
import { safariErrorToResult, safariResult } from './errors.js';
import { createSafariWebDriverManager } from './webDriverManager.js';
import { createSafariSessionManager } from './sessionManager.js';
import { createSafariLogger } from './logging.js';
import { classifyConnectionCapabilities, withCapabilityClassifications } from './connectionCapabilities.js';
import { createSafariHealthMonitor } from './healthMonitor.js';
import { createSafariSessionSecurity } from './sessionSecurity.js';

/**
 * @param {object} [options]
 * @param {object} [options.webDriverManager]  Injected manager (tests) — default: real manager from env.
 * @param {object} [options.sessionManager]    Injected manager (tests).
 * @param {object} [options.env]               Injected environment.
 * @param {object} [options.logger]            Structured logger.
 * @param {object} [options.healthMonitor]     Injected health monitor (tests).
 */
export function createSafariAdapter(options = {}) {
	const env = options.env ?? process.env;
	const enabled = env.QASE_SAFARI_ENABLED === 'true';
	const logger = options.logger ?? createSafariLogger();
	const webDriverManager = options.webDriverManager ?? createSafariWebDriverManager({ env, logger });
	const sessionManager = options.sessionManager ?? createSafariSessionManager({ webDriverManager, logger });
	// Phase 14 (#24099): session-security guard — ownership, concurrency cap,
	// inactivity sweep, guarded termination. Consultative: the manager's own
	// single-session lock and failure sweep stay intact. Injectable for tests.
	const sessionSecurity = options.sessionSecurity ?? createSafariSessionSecurity({ sessionManager, logger });
	const healthMonitor = options.healthMonitor ?? createSafariHealthMonitor({ webDriverManager, sessionManager, env, logger });

	let currentStatus = 'initialized';
	const status = () => currentStatus;

	/** Public connection-health snapshot (Phase 02 §8). */
	const health = () => healthMonitor.snapshot();

	/** Environment + endpoint honesty check before anything else. */
	async function initialize() {
		logger.event('initialize', currentStatus, {});
		if (!enabled) {
			currentStatus = 'environment_not_available';
			return safariResult(currentStatus, {
				reason: 'The Safari layer is default-off (QASE_SAFARI_ENABLED is not "true"); no Safari operation will be attempted.'
			});
		}
		healthMonitor.markConnecting();
		const connection = await webDriverManager.connect();
		currentStatus = connection.status;
		if (connection.ok) {
			healthMonitor.markConnected();
			healthMonitor.startPolling(); // opt-in (QASE_SAFARI_HEALTH_INTERVAL_MS, default off)
		} else {
			logger.event('health.mark-failed', connection.status, {});
		}
		logger.event('initialize.done', currentStatus, {});
		return connection;
	}

	/** Full initialization lifecycle: initialize → capability-aware readiness. */
	async function connect() {
		const init = await initialize();
		if (!init.ok) return init;
		currentStatus = 'ready_for_next_phase';
		return safariResult(currentStatus, { data: init.data });
	}

	/** Single health check on demand (bounded, never spawns anything). */
	const checkHealth = () => healthMonitor.check();

	async function createSession(sessionOptions = {}) {
		// Phase 14 (#24099): concurrency cap BEFORE any WebDriver command —
		// the refusal is audited (session.capRefused) and honest.
		const cap = sessionSecurity?.checkConcurrency?.();
		if (cap && cap.ok === false) {
			logger.event('adapter.create-session-refused', cap.code, {});
			return { ok: false, status: 'security_refused', code: cap.code, reason: cap.reason, data: null };
		}
		const created = await sessionManager.create(sessionOptions);
		logger.event('adapter.create-session', created.status, { sessionId: created.data?.sessionId });
		if (!created.ok) return created;
		// Ownership association audit (§2.3: session-user association recorded).
		if (sessionOptions.ownerUserId) {
			sessionSecurity?.noteActivity?.(created.data.sessionId);
		}
		// Phase 02 (#23526): classify the 11 connection capability rows and
		// attach them to the returned session data (optional gaps never fail
		// the connection — this is a report, not a gate).
		try {
			const rows = classifyConnectionCapabilities({ webDriverManager, logger });
			created.data = withCapabilityClassifications(created.data, rows);
			logger.event('adapter.capability-classified', 'initialized', { rows: rows.length });
		} catch (error) {
			logger.event('adapter.capability-classification-failed', 'partially_supported', { error: String(error?.message ?? error) });
		}
		return created;
	}

	/** Capability-gated script execution: refuses to run when the driver is not live. */
	async function executeScript(sessionId, script) {
		if (!webDriverManager.isAlive()) {
			return safariResult('webdriver_not_available', { reason: 'No live WebDriver connection — script execution is capability-gated off.' });
		}
		const executed = await webDriverManager.execute('execute-script', (driver) => {
			if (!sessionId) throw new Error('sessionId is required');
			return driver.executeScript(script);
		});
		return executed;
	}

	// ── API-facing introspection (Phase 02 #23528; read-only) ──
	const listSessions = () => sessionManager.list();
	const getSession = (sessionId) => sessionManager.lookup(sessionId) ?? null;
	const connectionConfig = () => webDriverManager.connectionConfig?.() ?? null;

	/**
	 * Validate a session against the LIVE driver (Phase 02 §5): re-read the W3C
	 * identity and confirm the driver is alive. Never invents a pass.
	 */
	async function validateSession(sessionId) {
		const record = sessionManager.lookup(sessionId) ?? null;
		if (!record) {
			return safariResult('webdriver_not_available', { reason: `No Safari session "${sessionId}" exists to validate.` });
		}
		if (!webDriverManager.isAlive()) {
			return safariResult('connection_failed', {
				reason: 'The WebDriver driver is no longer alive — the session cannot be validated (connect again).'
			});
		}
		const session = await webDriverManager.execute('validate-session-capabilities', (driver) => driver.getCapabilities?.());
		if (!session?.ok) {
			return safariResult('connection_failed', { reason: session?.reason ?? 'The live session did not respond to validation.' });
		}
		const caps = session.data?.value ?? session.data;
		const map = typeof caps?.get === 'function' ? (k) => caps.get(k) : (k) => caps?.[k];
		const verified = {
			sessionId: record.sessionId,
			webdriverSessionId: webDriverManager.session?.() ?? '',
			browserName: String(map?.('browserName') ?? record.browserName ?? ''),
			browserVersion: String(map?.('browserVersion') ?? record.browserVersion ?? ''),
			platformName: String(map?.('platformName') ?? record.platformName ?? ''),
			validatedAt: new Date().toISOString()
		};
		return safariResult('initialized', { data: verified });
	}


	/** Capability-gated screenshot: delegates to the WebDriver manager's takeScreenshot. */
	async function captureScreenshot(sessionId, _options = {}) {
		if (!webDriverManager.isAlive()) {
			return safariResult('capability_unsupported', {
				reason: 'No live Safari WebDriver session — screenshot capture is unavailable (viewport screenshots require a live W3C session).',
				data: { limitation: 'Screenshot capture requires a live remote macOS safaridriver session.', affectedOperation: 'captureScreenshot' }
			});
		}
		return webDriverManager.execute('take-screenshot', (driver) => {
			if (!sessionId) throw new Error('sessionId is required');
			return driver.takeScreenshot();
		});
	}

	function capabilities() {
		// Full capability detection is ticket #23197; the adapter exposes the
		// honest placeholder contract: environment-level status when no endpoint.
		if (!webDriverManager.isAlive()) {
			return [{
				capability: 'safari_automation',
				level: 'none',
				supported: false,
				limitation: 'No live Safari WebDriver session is available on this host.',
				affectedOperation: 'All Safari operations',
				status: env.QASE_SAFARI_WEBDRIVER_URL ? 'webdriver_not_available' : 'environment_not_available'
			}];
		}
		return [{
			capability: 'safari_automation',
			level: 'full',
			supported: true,
			status: 'ready_for_next_phase'
		}];
	}

	async function terminate() {
		healthMonitor.markTerminating();
		const terminated = await sessionManager.terminateAll('adapter termination');
		const quit = await webDriverManager.quit();
		currentStatus = 'initialized';
		healthMonitor.markTerminated();
		logger.event('adapter.terminated', 'initialized', {});
		return safariResult('initialized', { data: { sessions: terminated.data, driver: quit.data, health: healthMonitor.snapshot() } });
	}

	return {
		initialize,
		connect,
		createSession,
		executeScript,
		captureScreenshot,
		checkHealth,
		capabilities,
		health,
		validateSession,
		listSessions,
		getSession,
		connectionConfig,
		// Phase 14 (#24099) session-security surface:
		terminateSessionGuarded: (sessionId, userId, reason) => sessionSecurity?.terminateGuarded?.(sessionId, userId, reason),
		checkSessionOwnership: (sessionId, userId) => sessionSecurity?.checkOwnership?.(sessionId, userId) ?? null,
		sweepExpiredSessions: () => sessionSecurity?.sweepExpired?.() ?? { swept: 0, disabled: true },
		get webdriverUrl() { return webDriverManager.webdriverUrl; },
		terminate,
		status
	};
}
