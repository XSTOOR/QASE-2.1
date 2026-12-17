/**
 * Safari DOM Intelligence Engine — WebDriver manager
 * (Safari 00 ticket #23196; Prompt 00 Phase 03/02).
 *
 * Owns the W3C WebDriver connection to a remote macOS safaridriver endpoint
 * (QASE_SAFARI_WEBDRIVER_URL). Every operation is bounded by a timeout and
 * returns a structured SafariAdapterResult — never a raw throw, never a
 * hang. On this Linux host (no endpoint configured) connect() honestly
 * returns environment_not_available / webdriver_not_available.
 *
 * The manager is driver-factory-injectable: tests pass a fake WebDriver
 * builder; production uses selenium-webdriver.
 */
import { safariErrorToResult, safariResult } from './errors.js';
import { createSafariLogger } from './logging.js';
import { resolveSafariConnectionConfig } from './connectionConfig.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

/**
 * Retry classification: only connect-class failures are retried (the
 * 14 failure scenarios of Phase 02 §9 map to connect/network/status
 * failures). Success and non-retryable failures are returned immediately;
 * retries are never treated as proof of recovery — the final attempt's
 * honest failure reason is what callers see.
 */
function isRetryableConnectFailure(result) {
	return result.status === 'connection_failed' || result.status === 'initialization_failed';
}

/** Exponential backoff with jitter, capped at retryMaxDelayMs (injected for tests). */
function defaultBackoff(attempt, { retryBaseDelayMs, retryMaxDelayMs }) {
	const delay = Math.min(
		retryBaseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 100),
		retryMaxDelayMs
	);
	return delay;
}

function sleep(ms, clock) { return (clock?.sleep ?? globalSleep)(ms); }
function globalSleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

/**
 * @param {object} [options]
 * @param {string} [options.webdriverUrl]  Remote W3C endpoint (default: env QASE_SAFARI_WEBDRIVER_URL).
 * @param {object} [options.capabilities]  W3C capabilities JSON (default: env QASE_SAFARI_CAPABILITIES parsed).
 * @param {object} [options.env]           Injected environment (tests).
 * @param {number} [options.commandTimeoutMs] Per-command bounded timeout.
 * @param {object} [options.driverFactory] Injected factory: ({webdriverUrl, capabilities, timeoutMs}) => driver-like.
 * @param {object} [options.logger]        Structured logger.
 * @param {object} [options.clock]         Injected clock {sleep(ms)} for retry-delay tests.
 * @param {object} [options.config]        Injected resolved connection config (tests).
 */
export function createSafariWebDriverManager(options = {}) {
	const env = options.env ?? process.env;
	const webdriverUrl = (options.webdriverUrl ?? env.QASE_SAFARI_WEBDRIVER_URL ?? '').trim();
	const capabilities = options.capabilities
		?? (env.QASE_SAFARI_CAPABILITIES ? safeJsonParse(env.QASE_SAFARI_CAPABILITIES) : undefined);
	const logger = options.logger ?? createSafariLogger();
	const driverFactory = options.driverFactory ?? null; // production default resolved lazily
	const clock = options.clock ?? null;

	// Phase 02 (#23525): env-key resolved, validated, clamped. Invalid keys
	// are logged by name (SAF-CON-021) — never silently ignored.
	const config = options.config ?? resolveSafariConnectionConfig(env);
	if (config.invalid?.length) {
		for (const note of config.invalid) logger.event('webdriver.config.invalid', 'initialization_failed', { note });
	}
	const commandTimeoutMs = options.commandTimeoutMs ?? config.commandTimeoutMs;
	// An explicitly injected commandTimeoutMs acts as a single-knob override
	// for connect/shutdown too (Safari 00 compatibility: tests and callers
	// that set only commandTimeoutMs get all bounds tightened, not just
	// per-command).
	const connectTimeoutMs = options.commandTimeoutMs ?? config.connectTimeoutMs;
	const shutdownTimeoutMs = options.commandTimeoutMs ?? config.shutdownTimeoutMs;
	const maxRetries = config.maxRetries;
	const backoff = (attempt) => defaultBackoff(attempt, config);

	let driver = null; // the live W3C session driver (null until connect)
	let connectAttempts = 0; // total attempts across the last connect() call

	/** Bound any promise to a timeout — never hangs. */
	function bounded(promise, label, timeoutMs = commandTimeoutMs) {
		let timer;
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
		});
		return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
	}

	async function resolveProductionFactory() {
		const { Builder, Capabilities } = await import('selenium-webdriver');
		return ({ webdriverUrl: url, capabilities: caps, timeoutMs }) => {
			const builder = new Builder()
				.usingServer(url)
				.forBrowser('safari');
			if (caps) builder.withCapabilities(new Capabilities(caps));
			const built = builder.build();
			// Timeout configuration is best-effort and NEVER floats: an
			// unhandled rejection from a dead endpoint would crash the
			// process. The driver itself carries the W3C command timeout
			// via our bounded() wrapper either way.
			built.manage?.().setTimeouts?.({ script: timeoutMs, pageLoad: timeoutMs })?.catch?.(() => { /* best-effort timeout config */ });
			return built;
		};
	}

	/** One connect attempt (no retry logic). */
	async function connectOnce() {
		const factory = driverFactory ?? await resolveProductionFactory();
		// Pre-probe with fetch+AbortSignal.timeout FIRST (Phase 02 #23525):
		// selenium's raw http.request socket to an unreachable/blackhole
		// endpoint never errors and never settles — the dangling socket
		// holds the event loop open forever. A fetch probe with a hard abort
		// cleanly tears its own socket down at the bound, so a dead endpoint
		// fails honestly within connectTimeoutMs with no leaked handles.
		// (A refused/routable endpoint fails instantly on its own.)
		if (!driverFactory) {
			try {
				await fetch(new URL('status', webdriverUrl.endsWith('/') ? webdriverUrl : `${webdriverUrl}/`), { signal: AbortSignal.timeout(connectTimeoutMs) });
			} catch (error) {
				throw new Error(`safari webdriver endpoint unreachable at ${webdriverUrl}: ${error?.name ?? 'probe failed'}`);
			}
		}
		const built = await bounded(
			Promise.resolve(factory({ webdriverUrl, capabilities, timeoutMs: commandTimeoutMs })),
			'safari webdriver session creation',
			connectTimeoutMs
		);
		return built;
	}

	/**
	 * Establish the W3C session against the remote endpoint with bounded
	 * retry (Phase 02 §9): at most maxRetries retries of connect-class
	 * failures, exponential backoff with jitter capped at retryMaxDelayMs,
	 * each attempt logged. Retry is NOT proof of recovery — the final
	 * attempt's honest failure reason is returned.
	 */
	async function connect() {
		if (driver) return safariResult('initialized', { data: { alreadyConnected: true } });
		if (!webdriverUrl) {
			return safariResult(process.platform === 'darwin' ? 'webdriver_not_available' : 'environment_not_available', {
				reason: process.platform === 'darwin'
					? 'No WebDriver endpoint configured (QASE_SAFARI_WEBDRIVER_URL unset); a local safaridriver path must be provided on macOS.'
					: 'Real Safari automation requires a remote macOS WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL) — this host cannot run Safari natively.'
			});
		}
		connectAttempts = 0;
		let lastResult = null;
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			connectAttempts = attempt + 1;
			if (attempt > 0) {
				const delay = backoff(attempt - 1);
				logger.event('webdriver.connect-retry', 'initialized', { attempt, delayMs: delay });
				await sleep(delay, clock);
			}
			try {
				const built = await connectOnce();
				driver = built;
				await refreshSessionId(); // cache the real W3C session id (never fabricated)
				logger.event('webdriver.connected', 'initialized', { webdriverUrl: `${webdriverUrl}`, attempts: connectAttempts });
				return safariResult('initialized', { data: { webdriverUrl, attempts: connectAttempts } });
			} catch (error) {
				const result = safariErrorToResult(error);
				lastResult = result;
				logger.event('webdriver.connect-failed', result.status, { attempt, error: result.reason });
				if (!isRetryableConnectFailure(result)) break; // non-retryable: stop immediately
			}
		}
		const reason = lastResult?.reason ?? 'connect failed';
		return safariResult('connection_failed', {
			reason: `${reason} (after ${connectAttempts} attempt(s) — bounded retry exhausted; retries are not proof of recovery)`,
			data: { attempts: connectAttempts }
		});
	}

	/** Execute a W3C command on the live driver, bounded. */
	async function execute(label, operation) {
		if (!driver) {
			return safariResult('webdriver_not_available', { reason: 'No WebDriver session is active — connect() first.' });
		}
		try {
			const value = await bounded(Promise.resolve(operation(driver)), `safari ${label}`);
			return safariResult('initialized', { data: { value } });
		} catch (error) {
			const result = safariErrorToResult(error, { defaultStatus: 'connection_failed' });
			logger.event(`webdriver.${label}-failed`, result.status, { error: result.reason });
			return result;
		}
	}

	/**
	 * Terminate the W3C session (idempotent). Bounded shutdown
	 * (Phase 02 §9): a hung driver quit cannot stall the process beyond
	 * shutdownTimeoutMs (pattern: closeBounded in server/qa/browser.js).
	 */
	async function quit() {
		if (!driver) return safariResult('initialized', { data: { alreadyClosed: true } });
		const live = driver;
		driver = null;
		cachedSessionId = '';
		try {
			await bounded(Promise.resolve(live.quit?.()), 'safari driver quit', shutdownTimeoutMs);
			logger.event('webdriver.quit', 'initialized', {});
			return safariResult('initialized', { data: { closed: true } });
		} catch (error) {
			// quit failures are logged but the driver is already considered closed.
			const result = safariErrorToResult(error);
			logger.event('webdriver.quit-failed', result.status, { error: result.reason });
			return safariResult('partially_supported', { reason: `Session closed locally but the remote quit command failed or timed out (bounded at ${shutdownTimeoutMs}ms): ${result.reason}` });
		}
	}

	function isAlive() { return driver !== null; }

	/**
	 * The W3C session id from the live selenium driver (empty when unknown —
	 * never fabricated). Selenium's getSession() returns a PROMISE of a
	 * Session; it is resolved once after connect and cached (the W3C session
	 * id never changes during a session's lifetime).
	 */
	let cachedSessionId = '';

	async function refreshSessionId() {
		try {
			const maybe = driver?.getSession?.();
			const resolved = maybe && typeof maybe.then === 'function' ? await maybe : maybe;
			if (resolved) {
				const id = typeof resolved?.getId === 'function' ? resolved.getId() : resolved?.id;
				if (id) { cachedSessionId = String(id); return; }
			}
			const direct = driver?.session_?.id ?? driver?.sessionId;
			if (direct) cachedSessionId = String(direct);
		} catch { /* unknown session id is honest, not an error */ }
	}

	function session() {
		if (cachedSessionId) return cachedSessionId;
		try {
			const direct = driver?.session_?.id ?? driver?.sessionId;
			return direct ? String(direct) : '';
		} catch {
			return '';
		}
	}

	/** Attempt count of the last connect() call (observability/tests). */
	function attempts() { return connectAttempts; }

	/** Resolve configuration as a plain object (observability/tests). */
	function connectionConfig() { return { ...config, commandTimeoutMs, connectTimeoutMs, shutdownTimeoutMs, maxRetries }; }

	return { connect, execute, quit, isAlive, session, attempts, connectionConfig, get webdriverUrl() { return webdriverUrl; } };
}

function safeJsonParse(raw) {
	try { return JSON.parse(raw); } catch { return undefined; }
}
